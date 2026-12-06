package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"io"
	"log"
	"mime"
	"mime/multipart"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

type control struct {
	aiURL, rustURL, token, aiToken string
	aiClient, rustClient           *http.Client
}

func setTraceContextPropagation() {
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
		propagation.TraceContext{}, propagation.Baggage{},
	))
}

func setupTracing(ctx context.Context) (*sdktrace.TracerProvider, error) {
	setTraceContextPropagation()
	if strings.EqualFold(os.Getenv("OTEL_SDK_DISABLED"), "true") || strings.EqualFold(os.Getenv("OTEL_TRACES_EXPORTER"), "none") {
		return nil, nil
	}
	exporter, err := otlptracehttp.New(ctx)
	if err != nil {
		return nil, err
	}
	serviceName := os.Getenv("OTEL_SERVICE_NAME")
	if serviceName == "" {
		serviceName = "object-lab-control"
	}
	res, err := resource.New(ctx, resource.WithAttributes(
		attribute.String("service.name", serviceName),
		attribute.String("service.namespace", "object-lab"),
	))
	if err != nil {
		return nil, err
	}
	provider := sdktrace.NewTracerProvider(sdktrace.WithBatcher(exporter), sdktrace.WithResource(res))
	otel.SetTracerProvider(provider)
	return provider, nil
}

func instrumentedClient(timeout time.Duration) *http.Client {
	return &http.Client{Transport: otelhttp.NewTransport(http.DefaultTransport), Timeout: timeout}
}

func (c *control) authorized(r *http.Request) bool {
	got := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	return c.token != "" && subtle.ConstantTimeCompare([]byte(got), []byte(c.token)) == 1
}

func (c *control) serve() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"status":"ok","service":"object-lab-control"}`)
	})
	mux.HandleFunc("POST /api/lab/reconstruct", c.reconstruct)
	mux.HandleFunc("POST /api/lab/generate-image", c.generateImage)
	return mux
}

func (c *control) reconstruct(w http.ResponseWriter, r *http.Request) {
	if !c.authorized(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		http.Error(w, "multipart request required", http.StatusBadRequest)
		return
	}
	const maxBody = 20 << 20
	body, err := io.ReadAll(io.LimitReader(r.Body, maxBody+1))
	if err != nil || len(body) > maxBody {
		http.Error(w, "request too large", http.StatusRequestEntityTooLarge)
		return
	}
	reader := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	var manifest struct {
		Mode  string            `json:"mode"`
		Views []json.RawMessage `json:"views"`
	}
	found := false
	for {
		part, e := reader.NextPart()
		if e == io.EOF {
			break
		}
		if e != nil {
			http.Error(w, "invalid multipart", http.StatusBadRequest)
			return
		}
		if part.FormName() == "manifest" {
			if found {
				http.Error(w, "duplicate manifest", http.StatusBadRequest)
				return
			}
			found = true
			item, e := io.ReadAll(io.LimitReader(part, 65537))
			if e != nil || len(item) > 65536 || json.Unmarshal(item, &manifest) != nil {
				http.Error(w, "invalid manifest", http.StatusBadRequest)
				return
			}
		}
	}
	if !found || len(manifest.Views) < 1 || len(manifest.Views) > 8 || (manifest.Mode != "fast" && manifest.Mode != "quality" && manifest.Mode != "enhanced") {
		http.Error(w, "invalid mode or view count", http.StatusBadRequest)
		return
	}
	planInput, _ := json.Marshal(map[string]any{"view_count": len(manifest.Views), "mode": manifest.Mode, "requested_inferred_geometry": true})
	planReq, _ := http.NewRequestWithContext(r.Context(), http.MethodPost, c.aiURL+"/plan", bytes.NewReader(planInput))
	planReq.Header.Set("Content-Type", "application/json")
	planReq.Header.Set("X-Lab-Worker-Token", c.aiToken)
	planResp, err := c.aiClient.Do(planReq)
	if err != nil {
		http.Error(w, "AI controller unavailable", http.StatusBadGateway)
		return
	}
	defer planResp.Body.Close()
	if planResp.StatusCode != http.StatusOK {
		http.Error(w, "AI controller failed", http.StatusBadGateway)
		return
	}
	var plan struct{ Action, Reason string }
	if json.NewDecoder(io.LimitReader(planResp.Body, 4096)).Decode(&plan) != nil || (plan.Action != "reconstruct" && plan.Action != "request_more_views" && plan.Action != "stop") || len(plan.Reason) > 240 {
		http.Error(w, "AI controller returned invalid decision", http.StatusBadGateway)
		return
	}
	if plan.Action != "reconstruct" {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		json.NewEncoder(w).Encode(map[string]string{"action": plan.Action, "reason": plan.Reason})
		return
	}
	engineReq, _ := http.NewRequestWithContext(r.Context(), http.MethodPost, c.rustURL+"/api/objects/reconstruct", bytes.NewReader(body))
	engineReq.Header.Set("Content-Type", r.Header.Get("Content-Type"))
	engineResp, err := c.rustClient.Do(engineReq)
	if err != nil {
		http.Error(w, "reconstruction engine unavailable", http.StatusBadGateway)
		return
	}
	defer engineResp.Body.Close()
	if engineResp.StatusCode == http.StatusOK {
		w.Header().Set("Content-Type", "model/gltf-binary")
	} else {
		w.Header().Set("Content-Type", "application/json")
	}
	w.Header().Set("X-Lab-Controller-Decision", "reconstruct")
	w.WriteHeader(engineResp.StatusCode)
	io.Copy(w, io.LimitReader(engineResp.Body, 512<<20))
}

func (c *control) generateImage(w http.ResponseWriter, r *http.Request) {
	if !c.authorized(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 4097))
	if err != nil || len(body) > 4096 {
		http.Error(w, "request too large", http.StatusRequestEntityTooLarge)
		return
	}
	var input struct {
		Prompt string `json:"prompt"`
		Size   string `json:"size"`
	}
	if json.Unmarshal(body, &input) != nil || len(input.Prompt) < 3 || len(input.Prompt) > 1000 {
		http.Error(w, "invalid prompt", http.StatusBadRequest)
		return
	}
	req, _ := http.NewRequestWithContext(r.Context(), http.MethodPost, c.aiURL+"/generate-image", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Lab-Worker-Token", c.aiToken)
	resp, err := c.aiClient.Do(req)
	if err != nil {
		http.Error(w, "image AI unavailable", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(resp.StatusCode)
	io.Copy(w, io.LimitReader(resp.Body, 16<<20))
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	provider, err := setupTracing(ctx)
	if err != nil {
		log.Fatal("OpenTelemetry initialization failed")
	}
	if provider != nil {
		defer func() {
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := provider.Shutdown(shutdownCtx); err != nil {
				log.Printf("OpenTelemetry shutdown failed: %v", err)
			}
		}()
	}
	c := &control{aiURL: strings.TrimRight(os.Getenv("LAB_AI_URL"), "/"), rustURL: strings.TrimRight(os.Getenv("LAB_RUST_URL"), "/"), token: os.Getenv("LAB_API_TOKEN"), aiToken: os.Getenv("LAB_WORKER_TOKEN"), aiClient: instrumentedClient(4 * time.Minute), rustClient: instrumentedClient(30 * time.Minute)}
	if c.aiURL == "" || c.rustURL == "" || len(c.token) < 32 || len(c.aiToken) < 32 {
		log.Fatal("LAB_AI_URL, LAB_RUST_URL, LAB_API_TOKEN and LAB_WORKER_TOKEN (32+ characters) are required")
	}
	addr := os.Getenv("LAB_BIND")
	if addr == "" {
		addr = "127.0.0.1:8790"
	}
	server := &http.Server{Addr: addr, Handler: otelhttp.NewHandler(c.serve(), "objectlab.control")}
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdownCtx); err != nil {
			log.Printf("object lab control shutdown failed: %v", err)
		}
	}()
	log.Printf("object lab control listening on %s", addr)
	if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Printf("object lab control stopped: %v", err)
	}
}
