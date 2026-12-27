{{- define "qw.labels" -}}
app.kubernetes.io/name: quakewave
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{- define "qw.allLabels" -}}
{{ include "qw.labels" . }}
app.kubernetes.io/version: {{ .root.Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
{{- end }}

{{- define "qw.image" -}}
{{ .root.Values.image.registry }}/{{ .name }}:{{ .root.Values.image.tag }}
{{- end }}

{{- define "qw.brokers" -}}
{{- if .Values.redpanda.enabled -}}
{{- $list := list -}}
{{- range $i := until (int .Values.redpanda.replicas) -}}
{{- $list = append $list (printf "redpanda-%d.redpanda.%s.svc.cluster.local:9092" $i $.Release.Namespace) -}}
{{- end -}}
{{- join "," $list -}}
{{- else -}}{{ .Values.redpanda.external.brokers }}{{- end -}}
{{- end }}

{{- define "qw.env" -}}
- { name: QW_BROKERS, value: {{ include "qw.brokers" . | quote }} }
- { name: QW_SCHEMA_REGISTRY, value: {{ ternary (printf "http://redpanda-registry.%s.svc.cluster.local:8081" .Release.Namespace) .Values.redpanda.external.schemaRegistry .Values.redpanda.enabled | quote }} }
- { name: QW_REPLICATION, value: {{ .Values.redpanda.replication | quote }} }
- { name: QW_SESSION_SECONDS, value: {{ .Values.sessionSeconds | quote }} }
- { name: QW_VERSION, value: {{ .Values.image.tag | quote }} }
{{- if .Values.redpanda.tls.enabled }}
- { name: QW_KAFKA_TLS, value: "true" }
- { name: QW_KAFKA_CA, value: /etc/kafka-ca/ca.crt }
{{- end }}
{{- with .Values.tracing.endpoint }}
- { name: OTEL_EXPORTER_OTLP_ENDPOINT, value: {{ . | quote }} }
{{- end }}
{{- end }}

{{- define "qw.volumes" -}}
{{- if .Values.redpanda.tls.enabled }}
volumes: [{ name: kafka-ca, secret: { secretName: redpanda-tls, items: [{ key: ca.crt, path: ca.crt }] } }]
{{- end }}
{{- end }}

{{- define "qw.container" -}}
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities: { drop: [ALL] }
{{- if .Values.redpanda.tls.enabled }}
volumeMounts: [{ name: kafka-ca, mountPath: /etc/kafka-ca, readOnly: true }]
{{- end }}
{{- end }}

{{- define "qw.probes" -}}
readinessProbe: { httpGet: { path: /readyz, port: internal }, periodSeconds: 2, failureThreshold: 2 }
livenessProbe: { httpGet: { path: /healthz, port: internal }, periodSeconds: 10, failureThreshold: 3 }
startupProbe: { httpGet: { path: /healthz, port: internal }, periodSeconds: 2, failureThreshold: 60 }
{{- end }}

{{/* Spread over zones and machines, but never refuse to run. */}}
{{- define "qw.spread" -}}
securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: RuntimeDefault } }
topologySpreadConstraints:
  {{- range list "topology.kubernetes.io/zone" "kubernetes.io/hostname" }}
  - maxSkew: 1
    topologyKey: {{ . }}
    whenUnsatisfiable: ScheduleAnyway
    labelSelector: { matchLabels: { app.kubernetes.io/component: {{ $.component }} } }
  {{- end }}
{{- end }}

{{- define "qw.secret" -}}
- { name: {{ .env }}, valueFrom: { secretKeyRef: { name: {{ .root.Values.secrets.name }}, key: {{ .key }} } } }
{{- end }}
