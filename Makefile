# Run `make help` for the list.
SHELL := /bin/bash
COMPOSE := docker compose --env-file .env -f deploy/compose/compose.yaml
PY := ml/.venv/bin/python
PORT ?= 8090

.DEFAULT_GOAL := help
.PHONY: help demo up down clean monitoring live venv proto test test-go test-py test-web lint train benchmark shaking exposure aftershocks world lifelines \
	failure-tests failure-tests-kind load-test soak-test kind-up kind-down recordings rollback

help: ## Show this list
	@grep -hE '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-20s %s\n", $$1, $$2}'

demo: up ## Start everything and replay the Ridgecrest earthquake
	@PORT=$(PORT) deploy/replay.sh ridgecrest-m71
	@echo; echo "  Open http://localhost:$(PORT)"
	@echo "  Admin sign-in: user admin, password QW_ADMIN_PASSWORD in .env"; echo

up: ## Build and start the services
	@deploy/env.sh
	QW_PORT=$(PORT) $(COMPOSE) up -d --build --wait

down: ## Stop the services, keep the data
	$(COMPOSE) --profile monitoring --profile live down

clean: ## Stop the services and delete their stored data
	$(COMPOSE) --profile monitoring --profile live down --volumes

monitoring: ## Add Prometheus, Grafana (localhost:13000) and tracing
	OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 QW_PORT=$(PORT) $(COMPOSE) --profile monitoring up -d --wait

live: ## Follow the public live feed too
	$(COMPOSE) --profile live up -d ingest-live

venv: ## Create the Python environment for training and benchmarks
	python3 -m venv ml/.venv && ml/.venv/bin/pip install -q -r ml/requirements.txt

proto: ## Regenerate code from the message formats
	buf lint && buf generate && cp proto/quakewave/v1/quakewave.proto services/gen/quakewave/v1/

test: test-go test-py test-web ## Run all unit tests

test-go:
	cd services && go vet ./... && go test ./...

test-py:
	cd ml && .venv/bin/python -m pytest -q tests

test-web:
	cd web && npm run typecheck && npm test

lint: ## Lint everything
	buf lint
	cd services && test -z "$$(gofmt -l .)" && go vet ./...
	ml/.venv/bin/ruff check ml services/scorer bench web/scripts
	helm lint deploy/helm/quakewave -f deploy/helm/quakewave/values-kind.yaml
	terraform fmt -check -recursive deploy/terraform

train: ## Rebuild the training data and the model (about an hour)
	cd ml && .venv/bin/python -m quakewave_ml.dataset events --split train --count 420
	cd ml && .venv/bin/python -m quakewave_ml.dataset events --split val --count 60
	cd ml && .venv/bin/python -m quakewave_ml.dataset noise --split train --count 1000
	cd ml && .venv/bin/python -m quakewave_ml.dataset noise --split val --count 300
	cd ml && .venv/bin/python -m quakewave_ml.train --epochs 18 --steps 320

bin/qwtool: $(shell find services -name '*.go')
	cd services && go build -o ../bin/qwtool ./cmd/qwtool

benchmark: bin/qwtool ## Regenerate the full benchmark report
	$(PY) bench/fetch.py
	cd bench && ../$(PY) score.py && ../$(PY) tune.py && ../$(PY) phasenet.py && ../$(PY) clips.py && ../$(PY) run.py

shaking: ## Measure the shaking recorded in the bundled replays
	$(PY) bench/shaking.py

aftershocks: ## Fit and test the aftershock forecast
	$(PY) bench/aftershocks.py

exposure: ## Compare people exposed with USGS PAGER
	$(PY) bench/exposure.py

lifelines: ## Fetch the population grid and infrastructure again
	$(PY) bench/lifelines.py people
	$(PY) bench/lifelines.py places
	$(PY) bench/lifelines.py lines
	$(PY) bench/lifelines.py overview

world: ## Fetch the worldwide station, earthquake, city and travel-time data again
	for p in stations quakes times map; do $(PY) bench/world.py $$p & done; wait

load-test: bin/qwtool ## Measure speed at 1x, 5x and 10x the message rate
	$(PY) bench/load.py

soak-test: ## Run back-to-back replays for 24 hours
	$(PY) bench/load.py soak 24

failure-tests: bin/qwtool ## Run every failure test on the local stack
	$(PY) bench/failures.py compose

failure-tests-kind: bin/qwtool ## Run the pod and broker failure tests on kind
	$(PY) bench/failures.py kind

kind-up: ## Create a local Kubernetes cluster and deploy to it
	deploy/kind.sh up

kind-down: ## Delete the local cluster
	deploy/kind.sh down

recordings: bin/qwtool ## Record the runs shown on the public site
	$(PY) bench/recordings.py

rollback: ## Go back to the previous release on the current cluster
	helm rollback quakewave -n quakewave --wait
