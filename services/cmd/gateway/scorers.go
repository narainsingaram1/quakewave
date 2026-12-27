package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/quakewave/quakewave/services/internal/obs"
)

// scorerControl lists scorers and can kill one, for the failure demo.
type scorerControl interface {
	List(ctx context.Context) ([]scorerView, error)
	Kill(ctx context.Context, name string) error
}

func newScorerControl() scorerControl {
	if os.Getenv("KUBERNETES_SERVICE_HOST") != "" {
		if k, err := newKube(); err == nil {
			return k
		}
	}
	return &direct{hosts: strings.Split(obs.Env("QW_SCORERS", "localhost:9103"), ","), token: obs.Env("QW_INTERNAL_TOKEN", "dev-internal-token"),
		http: &http.Client{Timeout: 700 * time.Millisecond}}
}

// direct talks to the scorers themselves. Used with Docker Compose, where
// handing the gateway the Docker socket would give it the whole machine.
type direct struct {
	hosts []string
	token string
	http  *http.Client
}

func (d *direct) List(ctx context.Context) ([]scorerView, error) {
	out := make([]scorerView, 0, len(d.hosts))
	for _, h := range d.hosts {
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+h+"/readyz", nil)
		ok := false
		if res, err := d.http.Do(req); err == nil {
			res.Body.Close()
			ok = res.StatusCode == http.StatusOK
		}
		name, _, _ := strings.Cut(h, ":")
		out = append(out, scorerView{name, ok})
	}
	return out, nil
}

func (d *direct) Kill(ctx context.Context, name string) error {
	for _, h := range d.hosts {
		if n, _, _ := strings.Cut(h, ":"); n != name {
			continue
		}
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+h+"/v1/crash", nil)
		req.Header.Set("Authorization", "Bearer "+d.token)
		res, err := d.http.Do(req)
		if err != nil {
			return errors.New("that scorer is already down")
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusAccepted {
			return errors.New("that scorer does not accept crash requests")
		}
		return nil
	}
	return errors.New("no scorer with that name")
}

const (
	saDir    = "/var/run/secrets/kubernetes.io/serviceaccount/"
	selector = "app.kubernetes.io/component=scorer,quakewave.dev/killable=true"
)

// kube deletes labelled scorer pods. Its service account may do nothing else.
type kube struct {
	base, namespace string
	http            *http.Client
}

func newKube() (*kube, error) {
	ca, err := os.ReadFile(saDir + "ca.crt")
	if err != nil {
		return nil, err
	}
	ns, err := os.ReadFile(saDir + "namespace")
	if err != nil {
		return nil, err
	}
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(ca)
	return &kube{base: "https://" + os.Getenv("KUBERNETES_SERVICE_HOST") + ":" + os.Getenv("KUBERNETES_SERVICE_PORT"), namespace: string(ns),
		http: &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}}}}, nil
}

func (k *kube) do(ctx context.Context, method, path string, out any) error {
	token, err := os.ReadFile(saDir + "token") // rotated by the kubelet
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, method, k.base+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+string(token))
	res, err := k.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 {
		return fmt.Errorf("kubernetes answered %s", res.Status)
	}
	if out != nil {
		return json.NewDecoder(res.Body).Decode(out)
	}
	return nil
}

func (k *kube) List(ctx context.Context) ([]scorerView, error) {
	var pods struct {
		Items []struct {
			Metadata struct {
				Name              string
				DeletionTimestamp *string
			}
			Status struct {
				Conditions []struct{ Type, Status string }
			}
		}
	}
	err := k.do(ctx, http.MethodGet, "/api/v1/namespaces/"+k.namespace+"/pods?labelSelector="+url.QueryEscape(selector), &pods)
	if err != nil {
		return nil, err
	}
	out := []scorerView{}
	for _, p := range pods.Items {
		v := scorerView{Name: p.Metadata.Name}
		for _, c := range p.Status.Conditions {
			if c.Type == "Ready" && c.Status == "True" && p.Metadata.DeletionTimestamp == nil {
				v.Ready = true
			}
		}
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (k *kube) Kill(ctx context.Context, name string) error {
	pods, err := k.List(ctx)
	if err != nil {
		return err
	}
	for _, p := range pods {
		if p.Name == name { // only names that carry the label
			return k.do(ctx, http.MethodDelete, "/api/v1/namespaces/"+k.namespace+"/pods/"+url.PathEscape(name)+"?gracePeriodSeconds=0", nil)
		}
	}
	return errors.New("no scorer with that name")
}
