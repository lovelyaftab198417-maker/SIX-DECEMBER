package main

import (
	"bytes"
	"context"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
	"go.opentelemetry.io/otel/trace"
)

func testBody(t *testing.T) (*bytes.Buffer, string) {
	t.Helper()
	var body bytes.Buffer
	w := multipart.NewWriter(&body)
	p, err := w.CreateFormField("manifest")
	if err != nil {
		t.Fatal(err)
	}
	io.WriteString(p, `{"mode":"quality","views":[{"id":"front"}]}`)
	p, err = w.CreateFormField("view:front")
	if err != nil {
		t.Fatal(err)
	}
	p.Write([]byte("image bytes"))
	w.Close()
	return &body, w.FormDataContentType()
}

func TestControllerGatesAndForwards(t *testing.T) {
	aiCalls, rustCalls := 0, 0
	var aiTraceParent, rustTraceParent string
	ai := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		aiCalls++
		aiTraceParent = r.Header.Get("traceparent")
		if r.Header.Get("X-Lab-Worker-Token") != strings.Repeat("b", 32) {
			t.Error("missing worker token")
		}
		if r.URL.Path != "/plan" {
			t.Errorf("unexpected AI route %s", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"action":"reconstruct","reason":"one view is inferred"}`)
	}))
	defer ai.Close()
	rust := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rustCalls++
		rustTraceParent = r.Header.Get("traceparent")
		if r.URL.Path != "/api/objects/reconstruct" {
			t.Errorf("unexpected Rust route %s", r.URL.Path)
		}
		w.Write([]byte("glTF fixture"))
	}))
	defer rust.Close()
	aiClient := ai.Client()
	aiClient.Transport = otelhttp.NewTransport(aiClient.Transport)
	rustClient := rust.Client()
	rustClient.Transport = otelhttp.NewTransport(rustClient.Transport)
	c := &control{aiURL: ai.URL, rustURL: rust.URL, token: strings.Repeat("a", 32), aiToken: strings.Repeat("b", 32), aiClient: aiClient, rustClient: rustClient}
	body, contentType := testBody(t)
	r := httptest.NewRequest(http.MethodPost, "/api/lab/reconstruct", body)
	r.Header.Set("Content-Type", contentType)
	w := httptest.NewRecorder()
	c.serve().ServeHTTP(w, r)
	if w.Code != http.StatusUnauthorized || aiCalls != 0 || rustCalls != 0 {
		t.Fatalf("unauthorized request reached downstream: %d %d %d", w.Code, aiCalls, rustCalls)
	}
	body, contentType = testBody(t)
	r = httptest.NewRequest(http.MethodPost, "/api/lab/reconstruct", body)
	r.Header.Set("Content-Type", contentType)
	r.Header.Set("Authorization", "Bearer "+c.token)
	setTraceContextPropagation()
	traceID, _ := trace.TraceIDFromHex("0102030405060708090a0b0c0d0e0f10")
	spanID, _ := trace.SpanIDFromHex("0102030405060708")
	spanContext := trace.NewSpanContext(trace.SpanContextConfig{TraceID: traceID, SpanID: spanID, TraceFlags: trace.FlagsSampled})
	r = r.WithContext(trace.ContextWithSpanContext(context.Background(), spanContext))
	w = httptest.NewRecorder()
	c.serve().ServeHTTP(w, r)
	if w.Code != 200 || w.Body.String() != "glTF fixture" || aiCalls != 1 || rustCalls != 1 {
		t.Fatalf("controller did not forward: %d %s %d %d", w.Code, w.Body.String(), aiCalls, rustCalls)
	}
	const expectedTraceParent = "00-0102030405060708090a0b0c0d0e0f10-0102030405060708-01"
	if aiTraceParent != expectedTraceParent || rustTraceParent != expectedTraceParent {
		t.Fatalf("trace context not propagated: ai=%q rust=%q", aiTraceParent, rustTraceParent)
	}
}
