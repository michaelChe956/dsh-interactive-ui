package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
)

const testBearer = "kindergarten-test-token"

func newTestServer(t *testing.T) *server {
	t.Helper()
	st, err := openStore(filepath.Join(t.TempDir(), "store.json"))
	if err != nil {
		t.Fatal(err)
	}
	return newServer(testBearer, st)
}

type rpcReply struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  json.RawMessage `json:"result"`
	Error   json.RawMessage `json:"error"`
}

func postRPC(t *testing.T, client *http.Client, endpoint, token, session, accept string, id int, method string, params any) (*http.Response, []byte) {
	t.Helper()
	payload, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", accept)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if session != "" {
		req.Header.Set("Mcp-Session-Id", session)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode == http.StatusOK {
		wantType := "application/json"
		if strings.Contains(accept, "text/event-stream") && !strings.Contains(accept, "application/json") {
			wantType = "text/event-stream"
		}
		if got := resp.Header.Get("Content-Type"); got != wantType {
			t.Fatalf("HTTP 200 content type = %q, want %q", got, wantType)
		}
	}
	return resp, body
}

func postNotification(t *testing.T, client *http.Client, endpoint, token, session, method string, params any) (*http.Response, []byte) {
	t.Helper()
	payload, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if session != "" {
		req.Header.Set("Mcp-Session-Id", session)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	return resp, body
}

func initialize(t *testing.T, client *http.Client, endpoint string) string {
	t.Helper()
	resp, body := postRPC(t, client, endpoint, testBearer, "", "application/json", 1, "initialize", map[string]any{
		"protocolVersion": "2025-03-26",
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "p6a-test", "version": "1"},
	})
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "application/json" {
		t.Fatalf("initialize response headers = status %d content-type %q, body = %s", resp.StatusCode, resp.Header.Get("Content-Type"), body)
	}
	session := resp.Header.Get("Mcp-Session-Id")
	if session == "" {
		t.Fatal("initialize did not return Mcp-Session-Id")
	}
	if string(body) != `{"id":1,"jsonrpc":"2.0","result":{"capabilities":{"prompts":{},"tools":{}},"protocolVersion":"2025-03-26","serverInfo":{"name":"kindergarten-test-mcp","version":"1.0.0"}}}` {
		t.Fatalf("initialize response bytes = %q", body)
	}
	var reply rpcReply
	if err := json.Unmarshal(body, &reply); err != nil {
		t.Fatalf("decode initialize response: %v", err)
	}
	var result struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if err := json.Unmarshal(reply.Result, &result); err != nil || result.ProtocolVersion != "2025-03-26" {
		t.Fatalf("initialize protocol version = %q, error = %v", result.ProtocolVersion, err)
	}
	return session
}

func expectedRPCBytes(id int, result any) []byte {
	want, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
	return want
}

func assertRPCResultBytes(t *testing.T, body []byte, id int, result any) {
	t.Helper()
	want := expectedRPCBytes(id, result)
	if !bytes.Equal(body, want) {
		t.Fatalf("JSON-RPC response bytes = %q, want %q", body, want)
	}
}

func expectedEnrollment(requestID, child, birthDate, className, guardian, enrollmentID string) map[string]any {
	return map[string]any{
		"enrollment_id": enrollmentID,
		"request_id":    requestID,
		"child_name":    child,
		"birth_date":    birthDate,
		"class_name":    className,
		"guardian_name": guardian,
		"recipient_id":  "guardian_" + enrollmentID,
	}
}

func expectedNotice(requestID, enrollmentID, recipientID, body, notificationID string) map[string]any {
	return map[string]any{
		"notification_id": notificationID,
		"request_id":      requestID,
		"enrollment_id":   enrollmentID,
		"recipient_id":    recipientID,
		"body":            body,
		"delivery":        "stored_in_local_inbox",
	}
}

func expectedToolSuccess(result map[string]any) map[string]any {
	encoded, _ := json.Marshal(result)
	return map[string]any{
		"content":           []map[string]string{{"type": "text", "text": string(encoded)}},
		"structuredContent": result,
		"isError":           false,
	}
}

func expectedTools() []map[string]any {
	return []map[string]any{
		{
			"name": "student_enroll", "description": "Enroll a synthetic student in a local test kindergarten.",
			"inputSchema": map[string]any{
				"type": "object", "required": []string{"request_id", "child_name", "birth_date", "class_name", "guardian_name"}, "additionalProperties": false,
				"properties": map[string]any{
					"request_id":    map[string]any{"type": "string", "description": "Stable idempotency key."},
					"child_name":    map[string]any{"type": "string", "description": "Student name."},
					"birth_date":    map[string]any{"type": "string", "description": "Birth date in YYYY-MM-DD format."},
					"class_name":    map[string]any{"type": "string", "description": "Synthetic class name."},
					"guardian_name": map[string]any{"type": "string", "description": "Guardian name retained with the enrollment."},
				},
			},
		},
		{
			"name": "parent_notice_send", "description": "Store a notice in the synthetic local guardian inbox.",
			"inputSchema": map[string]any{
				"type": "object", "required": []string{"request_id", "enrollment_id", "recipient_id", "body"}, "additionalProperties": false,
				"properties": map[string]any{
					"request_id":    map[string]any{"type": "string", "description": "Stable idempotency key."},
					"enrollment_id": map[string]any{"type": "string", "description": "Enrollment identifier returned by student_enroll."},
					"recipient_id":  map[string]any{"type": "string", "description": "Guardian inbox identifier returned by student_enroll."},
					"body":          map[string]any{"type": "string", "description": "Notice body."},
				},
			},
		},
		{
			"name": "request_status", "description": "Read the result for a request owned by this service identity and namespace.",
			"inputSchema": map[string]any{
				"type": "object", "required": []string{"request_id"}, "additionalProperties": false,
				"properties": map[string]any{
					"request_id": map[string]any{"type": "string", "description": "Previously submitted request identifier."},
				},
			},
		},
		{
			"name": "submit_stage", "description": "Submit one enrollment stage and receive the next stage fields or the final receipt.",
			"inputSchema": map[string]any{
				"type": "object", "required": []string{"request_id", "stage", "fields"}, "additionalProperties": false,
				"properties": map[string]any{
					"request_id": map[string]any{"type": "string", "description": "Stable idempotency key."},
					"stage":      map[string]any{"type": "integer", "description": "Stage number: 1, 2, or 3."},
					"flow_id":    map[string]any{"type": "string", "description": "Enrollment flow identifier; required for stage 2 and 3 and rejected for stage 1."},
					"fields":     map[string]any{"type": "object", "description": "Exactly the four fields declared by next_stage for the current stage."},
				},
			},
		},
	}
}

func expectedToolError(message string) map[string]any {
	encoded, _ := json.Marshal(map[string]string{"error": message})
	return map[string]any{"content": []map[string]string{{"type": "text", "text": string(encoded)}}, "isError": true}
}

func toolCall(t *testing.T, client *http.Client, endpoint, token, session string, id int, name string, args map[string]any) (*http.Response, []byte) {
	t.Helper()
	return postRPC(t, client, endpoint, token, session, "application/json, text/event-stream", id, "tools/call", map[string]any{"name": name, "arguments": args})
}

func decodeToolResult(t *testing.T, body []byte) map[string]any {
	t.Helper()
	var reply rpcReply
	if err := json.Unmarshal(body, &reply); err != nil {
		t.Fatalf("decode JSON-RPC response: %v; body=%s", err, body)
	}
	if len(reply.Error) != 0 {
		t.Fatalf("JSON-RPC error: %s", reply.Error)
	}
	var result map[string]any
	if err := json.Unmarshal(reply.Result, &result); err != nil {
		t.Fatalf("decode tool result: %v", err)
	}
	return result
}

func resultText(t *testing.T, result map[string]any) map[string]any {
	t.Helper()
	content, ok := result["content"].([]any)
	if !ok || len(content) == 0 {
		t.Fatalf("tool result has no content: %#v", result)
	}
	first, ok := content[0].(map[string]any)
	if !ok {
		t.Fatalf("tool content is malformed: %#v", content[0])
	}
	text, ok := first["text"].(string)
	if !ok {
		t.Fatalf("tool content has no text: %#v", first)
	}
	var value map[string]any
	if err := json.Unmarshal([]byte(text), &value); err != nil {
		t.Fatalf("decode tool content: %v", err)
	}
	return value
}

func enrollArgs(requestID, child, guardian string) map[string]any {
	return map[string]any{
		"request_id":    requestID,
		"child_name":    child,
		"birth_date":    "2021-04-12",
		"class_name":    "Sunflower",
		"guardian_name": guardian,
	}
}

func TestAuthorizationRequiresBearerAndStatusDoesNotLeak(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")
	resp, enrolled := toolCall(t, client, h.URL+"/mcp", testBearer, session, 2, "student_enroll", enrollArgs("enroll-1", "Private Child", "Private Guardian"))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("enrollment status = %d, body = %s", resp.StatusCode, enrolled)
	}
	enrollmentResult := resultText(t, decodeToolResult(t, enrolled))
	wantEnrollment := expectedEnrollment("enroll-1", "Private Child", "2021-04-12", "Sunflower", "Private Guardian", enrollmentResult["enrollment_id"].(string))
	assertRPCResultBytes(t, enrolled, 2, expectedToolSuccess(wantEnrollment))

	for _, tc := range []struct {
		name  string
		token string
	}{
		{name: "missing bearer"},
		{name: "wrong bearer", token: "wrong-token"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			denied, body := toolCall(t, client, h.URL+"/mcp", tc.token, session, 3, "request_status", map[string]any{"request_id": "enroll-1"})
			if denied.StatusCode != http.StatusUnauthorized || string(body) != "unauthorized\n" {
				t.Fatalf("unauthorized response bytes = status %d, body = %q", denied.StatusCode, body)
			}
			if bytes.Contains(body, []byte("Private Child")) || bytes.Contains(body, []byte("Private Guardian")) || bytes.Contains(body, []byte("guardian_name")) {
				t.Fatalf("unauthorized status disclosed business data: %s", body)
			}
			for _, call := range []struct {
				name string
				args map[string]any
			}{
				{name: "student_enroll", args: enrollArgs("unauthorized-enroll", "Denied Child", "Denied Guardian")},
				{name: "parent_notice_send", args: map[string]any{"request_id": "unauthorized-notice", "enrollment_id": enrollmentResult["enrollment_id"], "recipient_id": enrollmentResult["recipient_id"], "body": "Denied notice"}},
			} {
				denied, body = toolCall(t, client, h.URL+"/mcp", tc.token, session, 5, call.name, call.args)
				if denied.StatusCode != http.StatusUnauthorized || string(body) != "unauthorized\n" {
					t.Fatalf("unauthorized %s response bytes = status %d, body = %q", call.name, denied.StatusCode, body)
				}
			}
		})
	}
	if s.store.requestCount() != 1 || s.store.inboxCount() != 0 {
		t.Fatalf("unauthorized calls mutated store: requests=%d inbox=%d", s.store.requestCount(), s.store.inboxCount())
	}

	resp, body := toolCall(t, client, h.URL+"/mcp", testBearer, session, 4, "request_status", map[string]any{"request_id": "not-owned"})
	if resp.StatusCode != http.StatusOK || string(body) != `{"id":4,"jsonrpc":"2.0","result":{"content":[{"text":"{\"error\":\"request_id not found or not owned\"}","type":"text"}],"isError":true}}` {
		t.Fatalf("unknown request status = %d, body=%s", resp.StatusCode, body)
	}
	if bytes.Contains(body, []byte("Private Child")) || bytes.Contains(body, []byte("Private Guardian")) || bytes.Contains(body, []byte("guardian_name")) {
		t.Fatalf("cross-owner status disclosed business data: %s", body)
	}
	if _, err := s.store.status("enroll-1", "another-service", syntheticNamespace); err == nil {
		t.Fatal("status accepted a different service identity")
	}
	if _, err := s.store.status("enroll-1", serviceIdentity, "another-namespace"); err == nil {
		t.Fatal("status accepted a different namespace")
	}
}

func TestDSHModernDiscoverNegotiatesInitializeAndListsTools(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	endpoint := h.URL + "/mcp"

	resp, body := postRPC(t, client, endpoint, testBearer, "", "application/json", 1, "server/discover", map[string]any{
		"_meta": map[string]any{"io.modelcontextprotocol/protocolVersion": "2026-07-28"},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("server/discover status = %d, body=%s", resp.StatusCode, body)
	}
	assertRPCResultBytes(t, body, 1, map[string]any{
		"supportedVersions": []string{"2025-11-25", "2025-03-26"},
		"capabilities":      map[string]any{"tools": map[string]any{}, "prompts": map[string]any{}},
		"serverInfo":        map[string]any{"name": "kindergarten-test-mcp", "version": "1.0.0"},
		"instructions":      "Local synthetic kindergarten test service.",
	})
	if resp.Header.Get("Mcp-Session-Id") != "" {
		t.Fatal("server/discover unexpectedly created a session")
	}

	resp, body = postRPC(t, client, endpoint, testBearer, "", "application/json", 2, "initialize", map[string]any{
		"protocolVersion": "2025-11-25",
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "dsh-sdk", "version": "1"},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("2025-11-25 initialize status = %d, body=%s", resp.StatusCode, body)
	}
	session := resp.Header.Get("Mcp-Session-Id")
	if session == "" {
		t.Fatal("modern initialize did not return a session")
	}
	assertRPCResultBytes(t, body, 2, map[string]any{
		"protocolVersion": "2025-11-25",
		"capabilities":    map[string]any{"tools": map[string]any{}, "prompts": map[string]any{}},
		"serverInfo":      map[string]any{"name": "kindergarten-test-mcp", "version": "1.0.0"},
	})
	resp, body = postRPC(t, client, endpoint, testBearer, session, "application/json", 3, "tools/list", map[string]any{})
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Mcp-Session-Id") != session {
		t.Fatalf("modern session tools/list = status %d session=%q body=%s", resp.StatusCode, resp.Header.Get("Mcp-Session-Id"), body)
	}
	assertRPCResultBytes(t, body, 3, map[string]any{"tools": expectedTools()})
}

func TestToolsCallAcceptsStudioIdempotencyMetadata(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	endpoint := h.URL + "/mcp"
	session := initialize(t, client, endpoint)
	args := enrollArgs("meta-business-key", "Metadata Child", "Metadata Guardian")
	var enrollmentID string
	for i, metadataID := range []string{"studio-operation-1", "studio-operation-2"} {
		params := map[string]any{
			"name":      "student_enroll",
			"arguments": args,
			"_meta": map[string]any{
				"idempotency_key":                         metadataID,
				"io.modelcontextprotocol/protocolVersion": "2026-07-28",
				"trace": map[string]any{"request": "opaque"},
			},
		}
		resp, body := postRPC(t, client, endpoint, testBearer, session, "application/json", i+2, "tools/call", params)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("metadata tools/call status = %d, body=%s", resp.StatusCode, body)
		}
		result := resultText(t, decodeToolResult(t, body))
		if result["enrollment_id"] == nil {
			t.Fatalf("Studio _meta was rejected: %s", body)
		}
		if enrollmentID == "" {
			enrollmentID = result["enrollment_id"].(string)
		}
		want := expectedEnrollment("meta-business-key", "Metadata Child", "2021-04-12", "Sunflower", "Metadata Guardian", enrollmentID)
		assertRPCResultBytes(t, body, i+2, expectedToolSuccess(want))
		if result["enrollment_id"] != enrollmentID {
			t.Fatalf("_meta changed request_id replay result: got %#v, want enrollment %q", result, enrollmentID)
		}
	}
	unknownParams := map[string]any{
		"name":      "student_enroll",
		"arguments": args,
		"_meta": map[string]any{
			"idempotency_key":                         "studio-operation-3",
			"io.modelcontextprotocol/protocolVersion": "2026-07-28",
			"trace": map[string]any{"request": "opaque"},
		},
		"unexpected": true,
	}
	resp, body := postRPC(t, client, endpoint, testBearer, session, "application/json", 4, "tools/call", unknownParams)
	assertRPCResultBytes(t, body, 4, expectedToolError("invalid tool arguments"))
	if resp.StatusCode != http.StatusOK || s.store.requestCount() != 1 || s.store.enrollmentCount() != 1 {
		t.Fatalf("unknown tools/call parameter was accepted or mutated store: status=%d requests=%d enrollments=%d", resp.StatusCode, s.store.requestCount(), s.store.enrollmentCount())
	}
}

func TestEnrollmentRejectsMissingGuardianAndSpoofedIdentityWithoutMutation(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")

	missing := enrollArgs("missing-guardian", "Child", " ")
	resp, body := toolCall(t, client, h.URL+"/mcp", testBearer, session, 2, "student_enroll", missing)
	assertRPCResultBytes(t, body, 2, expectedToolError("request_id, child_name, class_name, and guardian_name are required"))
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"isError":true`) {
		t.Fatalf("missing guardian response = %d, body=%s", resp.StatusCode, body)
	}
	spoofed := enrollArgs("spoofed-user", "Child", "Guardian")
	spoofed["user_id"] = "admin"
	resp, body = toolCall(t, client, h.URL+"/mcp", testBearer, session, 3, "student_enroll", spoofed)
	assertRPCResultBytes(t, body, 3, expectedToolError(`json: unknown field "user_id"`))
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"isError":true`) {
		t.Fatalf("spoofed user response = %d, body=%s", resp.StatusCode, body)
	}
	if got := s.store.requestCount(); got != 0 {
		t.Fatalf("rejected requests mutated store: %d records", got)
	}
}

func TestRequestIDReplayIsIdempotentAndConflictsAcrossToolOrArgs(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")
	resp, body := toolCall(t, client, h.URL+"/mcp", testBearer, session, 2, "student_enroll", enrollArgs("same-key", "Child A", "Guardian A"))
	if resp.StatusCode != http.StatusOK || strings.Contains(string(body), `"isError":true`) {
		t.Fatalf("first enrollment = %d, body=%s", resp.StatusCode, body)
	}
	first := resultText(t, decodeToolResult(t, body))
	if id, ok := first["enrollment_id"].(string); !ok || !strings.HasPrefix(id, "enr_") || first["recipient_id"] != "guardian_"+id {
		t.Fatalf("registration ids are not dynamic and linked: %#v", first)
	}
	wantFirst := expectedEnrollment("same-key", "Child A", "2021-04-12", "Sunflower", "Guardian A", first["enrollment_id"].(string))
	assertRPCResultBytes(t, body, 2, expectedToolSuccess(wantFirst))
	resp, body = toolCall(t, client, h.URL+"/mcp", testBearer, session, 3, "student_enroll", enrollArgs("same-key", "Child A", "Guardian A"))
	second := resultText(t, decodeToolResult(t, body))
	assertRPCResultBytes(t, body, 3, expectedToolSuccess(wantFirst))
	if resp.StatusCode != http.StatusOK || first["enrollment_id"] != second["enrollment_id"] || s.store.enrollmentCount() != 1 {
		t.Fatalf("same arguments did not replay stored result: first=%v second=%v", first, second)
	}

	resp, body = toolCall(t, client, h.URL+"/mcp", testBearer, session, 4, "student_enroll", enrollArgs("same-key", "Child B", "Guardian A"))
	assertRPCResultBytes(t, body, 4, expectedToolError("request_id is already owned by a different request"))
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"isError":true`) {
		t.Fatalf("changed arguments were not rejected: %d %s", resp.StatusCode, body)
	}
	resp, body = toolCall(t, client, h.URL+"/mcp", testBearer, session, 5, "parent_notice_send", map[string]any{
		"request_id": "same-key", "enrollment_id": first["enrollment_id"], "recipient_id": first["recipient_id"], "body": "Hello",
	})
	assertRPCResultBytes(t, body, 5, expectedToolError("request_id is already owned by a different request"))
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"isError":true`) {
		t.Fatalf("changed tool/target was not rejected: %d %s", resp.StatusCode, body)
	}
	resp, body = toolCall(t, client, h.URL+"/mcp", testBearer, session, 6, "student_enroll", enrollArgs("different-key", "Child C", "Guardian C"))
	third := resultText(t, decodeToolResult(t, body))
	thirdExpected := expectedEnrollment("different-key", "Child C", "2021-04-12", "Sunflower", "Guardian C", third["enrollment_id"].(string))
	assertRPCResultBytes(t, body, 6, expectedToolSuccess(thirdExpected))
	if third["enrollment_id"] == first["enrollment_id"] || s.store.enrollmentCount() != 2 {
		t.Fatalf("separate registration did not receive its own id: first=%v third=%v", first, third)
	}
	if got := s.store.inboxCount(); got != 0 {
		t.Fatalf("conflicting calls mutated inbox: %d notices", got)
	}
}

func TestNoticeAcceptsOnlyEnrollmentGuardianAndStoresLocalInbox(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")
	resp, body := toolCall(t, client, h.URL+"/mcp", testBearer, session, 2, "student_enroll", enrollArgs("enroll-notice", "Child", "Guardian"))
	enrollment := resultText(t, decodeToolResult(t, body))
	assertRPCResultBytes(t, body, 2, expectedToolSuccess(expectedEnrollment("enroll-notice", "Child", "2021-04-12", "Sunflower", "Guardian", enrollment["enrollment_id"].(string))))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("enrollment status = %d", resp.StatusCode)
	}

	args := map[string]any{"request_id": "notice-invalid", "enrollment_id": enrollment["enrollment_id"], "recipient_id": "foreign-inbox", "body": "Secret notice"}
	resp, body = toolCall(t, client, h.URL+"/mcp", testBearer, session, 3, "parent_notice_send", args)
	assertRPCResultBytes(t, body, 3, expectedToolError("recipient is outside the enrollment inbox"))
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"isError":true`) || s.store.inboxCount() != 0 {
		t.Fatalf("invalid recipient was not rejected without inbox mutation: %d %s", resp.StatusCode, body)
	}
	args["recipient_id"] = enrollment["recipient_id"]
	resp, body = toolCall(t, client, h.URL+"/mcp", testBearer, session, 4, "parent_notice_send", args)
	notice := resultText(t, decodeToolResult(t, body))
	if id, ok := notice["notification_id"].(string); !ok || !strings.HasPrefix(id, "notice_") {
		t.Fatalf("notice id is not dynamically registered: %#v", notice)
	}
	wantNotice := expectedNotice("notice-invalid", enrollment["enrollment_id"].(string), enrollment["recipient_id"].(string), "Secret notice", notice["notification_id"].(string))
	assertRPCResultBytes(t, body, 4, expectedToolSuccess(wantNotice))
	if resp.StatusCode != http.StatusOK || s.store.inboxCount() != 1 || notice["notification_id"] == "" {
		t.Fatalf("authorized notice was not delivered to local inbox: %d %s", resp.StatusCode, body)
	}
}

func TestToolSchemasUseOnlyDSHSupportedConstraints(t *testing.T) {
	unsupported := map[string]struct{}{
		"minLength": {},
		"maxLength": {},
		"pattern":   {},
		"format":    {},
		"minimum":   {},
		"maximum":   {},
		"minItems":  {},
		"maxItems":  {},
	}
	var check func(path string, value any)
	check = func(path string, value any) {
		t.Helper()
		switch typed := value.(type) {
		case map[string]any:
			for key, child := range typed {
				if _, found := unsupported[key]; found {
					t.Errorf("tool schema %s contains DSH-unsupported keyword %q", path, key)
				}
				check(path+"/"+key, child)
			}
		case []any:
			for index, child := range typed {
				check(fmt.Sprintf("%s/%d", path, index), child)
			}
		case []map[string]any:
			for index, child := range typed {
				check(fmt.Sprintf("%s/%d", path, index), child)
			}
		}
	}
	check("tools", toolDefinitions())
}

func TestMCPHandshakeCapabilitiesAndExactHealthBytes(t *testing.T) {
	h := httptest.NewServer(newTestServer(t))
	defer h.Close()
	client := h.Client()
	endpoint := h.URL + "/mcp"
	session := initialize(t, client, endpoint)

	resp, body := postNotification(t, client, endpoint, testBearer, "", "notifications/initialized", map[string]any{})
	if resp.StatusCode != http.StatusBadRequest || string(body) != "valid MCP session required\n" {
		t.Fatalf("initialized missing-session response bytes = %d %q", resp.StatusCode, body)
	}
	resp, body = postRPC(t, client, endpoint, testBearer, "", "application/json", 3, "tools/list", map[string]any{})
	if resp.StatusCode != http.StatusBadRequest || string(body) != "valid MCP session required\n" {
		t.Fatalf("tools/list missing-session response bytes = %d %q", resp.StatusCode, body)
	}
	resp, body = postNotification(t, client, endpoint, testBearer, session, "notifications/initialized", map[string]any{})
	if resp.StatusCode != http.StatusAccepted || len(body) != 0 {
		t.Fatalf("initialized response bytes = %d %q", resp.StatusCode, body)
	}
	resp, body = postRPC(t, client, endpoint, testBearer, session, "application/json", 5, "tools/list", map[string]any{})
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "application/json" || resp.Header.Get("Mcp-Session-Id") != session {
		t.Fatalf("tools/list response headers = status %d content-type %q session %q, body=%s", resp.StatusCode, resp.Header.Get("Content-Type"), resp.Header.Get("Mcp-Session-Id"), body)
	}
	var listed struct {
		Result struct {
			Tools []struct {
				Name string `json:"name"`
			} `json:"tools"`
		} `json:"result"`
	}
	assertRPCResultBytes(t, body, 5, map[string]any{"tools": expectedTools()})
	if err := json.Unmarshal(body, &listed); err != nil {
		t.Fatal(err)
	}
	wantTools := []string{"student_enroll", "parent_notice_send", "request_status", "submit_stage"}
	if len(listed.Result.Tools) != len(wantTools) {
		t.Fatalf("listed %d tools: %s", len(listed.Result.Tools), body)
	}
	for i, want := range wantTools {
		if listed.Result.Tools[i].Name != want {
			t.Fatalf("tool[%d] = %q, want %q", i, listed.Result.Tools[i].Name, want)
		}
	}
	resp, body = postRPC(t, client, endpoint, testBearer, session, "application/json", 6, "prompts/list", map[string]any{})
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "application/json" || resp.Header.Get("Mcp-Session-Id") != session || string(body) != `{"id":6,"jsonrpc":"2.0","result":{"prompts":[]}}` {
		t.Fatalf("prompts/list response = %d, body=%s", resp.StatusCode, body)
	}

	healthReq, err := http.NewRequest(http.MethodGet, h.URL+"/healthz", nil)
	if err != nil {
		t.Fatal(err)
	}
	healthResp, err := client.Do(healthReq)
	if err != nil {
		t.Fatal(err)
	}
	healthBody, err := io.ReadAll(healthResp.Body)
	_ = healthResp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if healthResp.StatusCode != http.StatusOK || healthResp.Header.Get("Content-Type") != "application/json" || string(healthBody) != `{"status":"ok"}` {
		t.Fatalf("health contract mismatch: status=%d content-type=%q body=%q", healthResp.StatusCode, healthResp.Header.Get("Content-Type"), healthBody)
	}
	if bytes.Contains(healthBody, []byte("tools")) || bytes.Contains(healthBody, []byte("enrollment")) {
		t.Fatalf("health exposed business data or tools: %s", healthBody)
	}
}

func TestToolsCallReturnsSSEWhenRequested(t *testing.T) {
	h := httptest.NewServer(newTestServer(t))
	defer h.Close()
	client := h.Client()
	endpoint := h.URL + "/mcp"
	session := initialize(t, client, endpoint)
	resp, body := postRPC(t, client, endpoint, testBearer, session, "text/event-stream", 2, "tools/call", map[string]any{
		"name": "student_enroll", "arguments": enrollArgs("sse-enroll", "SSE Child", "SSE Guardian"),
	})
	data := strings.TrimSuffix(strings.TrimPrefix(string(body), "event: message\ndata: "), "\n\n")
	sseResult := resultText(t, decodeToolResult(t, []byte(data)))
	wantSSEEnrollment := expectedEnrollment("sse-enroll", "SSE Child", "2021-04-12", "Sunflower", "SSE Guardian", sseResult["enrollment_id"].(string))
	wantSSE := "event: message\ndata: " + string(expectedRPCBytes(2, expectedToolSuccess(wantSSEEnrollment))) + "\n\n"
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "text/event-stream" || string(body) != wantSSE {
		t.Fatalf("SSE response bytes mismatch: status=%d content-type=%q body=%q want=%q", resp.StatusCode, resp.Header.Get("Content-Type"), body, wantSSE)
	}
	if got := h.Config.Handler.(*server).store.enrollmentCount(); got != 1 {
		t.Fatalf("SSE tools/call did not execute authorized enrollment: %d", got)
	}
}

func TestStorePersistsEnrollmentNoticeAndStatusAcrossRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "store.json")
	st, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	s := newServer(testBearer, st)
	h := httptest.NewServer(s)
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")
	resp, body := toolCall(t, client, h.URL+"/mcp", testBearer, session, 2, "student_enroll", enrollArgs("persist-enroll", "Persisted Child", "Persisted Guardian"))
	enrollment := resultText(t, decodeToolResult(t, body))
	wantPersistedEnrollment := expectedEnrollment("persist-enroll", "Persisted Child", "2021-04-12", "Sunflower", "Persisted Guardian", enrollment["enrollment_id"].(string))
	assertRPCResultBytes(t, body, 2, expectedToolSuccess(wantPersistedEnrollment))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("enrollment response = %d, %s", resp.StatusCode, body)
	}
	resp, body = toolCall(t, client, h.URL+"/mcp", testBearer, session, 3, "parent_notice_send", map[string]any{
		"request_id": "persist-notice", "enrollment_id": enrollment["enrollment_id"], "recipient_id": enrollment["recipient_id"], "body": "Persisted notice",
	})
	persistNotice := resultText(t, decodeToolResult(t, body))
	assertRPCResultBytes(t, body, 3, expectedToolSuccess(expectedNotice("persist-notice", enrollment["enrollment_id"].(string), enrollment["recipient_id"].(string), "Persisted notice", persistNotice["notification_id"].(string))))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("notice response = %d, %s", resp.StatusCode, body)
	}
	h.Close()

	reopened, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	restarted := httptest.NewServer(newServer(testBearer, reopened))
	defer restarted.Close()
	restartedSession := initialize(t, restarted.Client(), restarted.URL+"/mcp")
	resp, body = toolCall(t, restarted.Client(), restarted.URL+"/mcp", testBearer, restartedSession, 2, "request_status", map[string]any{"request_id": "persist-enroll"})
	wantPersisted := expectedEnrollment("persist-enroll", "Persisted Child", "2021-04-12", "Sunflower", "Persisted Guardian", enrollment["enrollment_id"].(string))
	assertRPCResultBytes(t, body, 2, expectedToolSuccess(wantPersisted))
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "Persisted Guardian") || !strings.Contains(string(body), "Persisted Child") {
		t.Fatalf("restarted enrollment status lost guardian or enrollment: %d %s", resp.StatusCode, body)
	}
	resp, body = toolCall(t, restarted.Client(), restarted.URL+"/mcp", testBearer, restartedSession, 3, "request_status", map[string]any{"request_id": "persist-notice"})
	persistedNotice := expectedNotice("persist-notice", enrollment["enrollment_id"].(string), enrollment["recipient_id"].(string), "Persisted notice", persistNotice["notification_id"].(string))
	assertRPCResultBytes(t, body, 3, expectedToolSuccess(persistedNotice))
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "Persisted notice") || reopened.inboxCount() != 1 {
		t.Fatalf("restarted notice status/inbox lost: %d %s", resp.StatusCode, body)
	}
}

func TestMCPInitializationCapsSessionCount(t *testing.T) {
	const sessionLimit = 1024
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	for i := 1; i <= sessionLimit+1; i++ {
		resp, body := postRPC(t, client, h.URL+"/mcp", testBearer, "", "application/json", i, "initialize", map[string]any{
			"protocolVersion": "2025-03-26",
			"capabilities":    map[string]any{},
			"clientInfo":      map[string]any{"name": "capacity-test", "version": "1"},
		})
		if i <= sessionLimit {
			if resp.StatusCode != http.StatusOK || resp.Header.Get("Mcp-Session-Id") == "" {
				t.Fatalf("initialize %d failed before capacity: status=%d body=%s", i, resp.StatusCode, body)
			}
			continue
		}
		want := `{"error":{"code":-32603,"message":"MCP session capacity reached"},"id":1025,"jsonrpc":"2.0"}` + "\n"
		if resp.StatusCode != http.StatusOK || resp.Header.Get("Mcp-Session-Id") != "" || string(body) != want {
			t.Fatalf("over-capacity initialize response = status %d session=%q body=%q, want %q", resp.StatusCode, resp.Header.Get("Mcp-Session-Id"), body, want)
		}
	}
	if got := len(s.sessions); got != sessionLimit {
		t.Fatalf("session count = %d, want cap %d", got, sessionLimit)
	}
}

func TestExpiredMCPSessionsAreRejectedAndPruned(t *testing.T) {
	s := newTestServer(t)
	s.sessionTTL = time.Minute
	s.maxSessions = 2
	now := time.Unix(1_800_000_000, 0)
	s.now = func() time.Time { return now }
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	endpoint := h.URL + "/mcp"
	firstSession := initialize(t, client, endpoint)
	secondSession := initialize(t, client, endpoint)

	resp, body := postRPC(t, client, endpoint, testBearer, "", "application/json", 3, "initialize", map[string]any{
		"protocolVersion": "2025-03-26",
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "capacity-test", "version": "1"},
	})
	wantCapacity := `{"error":{"code":-32603,"message":"MCP session capacity reached"},"id":3,"jsonrpc":"2.0"}` + "\n"
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Mcp-Session-Id") != "" || string(body) != wantCapacity {
		t.Fatalf("capacity response = status %d session=%q body=%q, want %q", resp.StatusCode, resp.Header.Get("Mcp-Session-Id"), body, wantCapacity)
	}

	now = now.Add(time.Minute)
	resp, body = postRPC(t, client, endpoint, testBearer, firstSession, "application/json", 4, "tools/list", map[string]any{})
	if resp.StatusCode != http.StatusBadRequest || string(body) != "valid MCP session required\n" {
		t.Fatalf("expired session response bytes = status %d body=%q", resp.StatusCode, body)
	}
	if got := len(s.sessions); got != 0 {
		t.Fatalf("expired sessions remain recorded: %d", got)
	}
	freshSession := initialize(t, client, endpoint)
	if freshSession == firstSession || freshSession == secondSession || len(s.sessions) != 1 {
		t.Fatalf("expired capacity was not reclaimed: first=%q second=%q fresh=%q count=%d", firstSession, secondSession, freshSession, len(s.sessions))
	}
	resp, body = postRPC(t, client, endpoint, testBearer, secondSession, "application/json", 5, "tools/list", map[string]any{})
	if resp.StatusCode != http.StatusBadRequest || string(body) != "valid MCP session required\n" || len(s.sessions) != 1 {
		t.Fatalf("old session became valid after reclamation: status=%d count=%d body=%q", resp.StatusCode, len(s.sessions), body)
	}
}

func TestGETStreamRequiresBearerAndSessionThenReturnsSSE(t *testing.T) {
	h := httptest.NewServer(newTestServer(t))
	defer h.Close()
	endpoint := h.URL + "/mcp"
	client := h.Client()
	session := initialize(t, client, endpoint)
	for _, tc := range []struct {
		token, session string
		want           int
	}{
		{token: testBearer, session: "", want: http.StatusBadRequest},
		{token: "wrong-token", session: session, want: http.StatusUnauthorized},
	} {
		req, _ := http.NewRequest(http.MethodGet, endpoint, nil)
		req.Header.Set("Accept", "text/event-stream")
		req.Header.Set("Authorization", "Bearer "+tc.token)
		if tc.session != "" {
			req.Header.Set("Mcp-Session-Id", tc.session)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		wantBody := "valid MCP session required\n"
		if tc.token == "wrong-token" {
			wantBody = "unauthorized\n"
		}
		if string(body) != wantBody {
			t.Fatalf("GET rejection response bytes = %q, want %q", body, wantBody)
		}
		if resp.StatusCode != tc.want {
			t.Fatalf("GET status = %d, want %d", resp.StatusCode, tc.want)
		}
	}
	req, _ := http.NewRequest(http.MethodGet, endpoint, nil)
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Authorization", "Bearer "+testBearer)
	req.Header.Set("Mcp-Session-Id", session)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("GET stream response = %d %q", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
}

func TestStartupValidationExitsBeforeAcceptingConnections(t *testing.T) {
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []string{"missing-token", "empty-token", "unreadable-token", "store-init-failure"} {
		t.Run(tc, func(t *testing.T) {
			probe, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			addr := probe.Addr().String()
			_ = probe.Close()
			dir := t.TempDir()
			tokenPath := filepath.Join(dir, "token")
			storePath := filepath.Join(dir, "store.json")
			switch tc {
			case "empty-token":
				if err := os.WriteFile(tokenPath, nil, 0o600); err != nil {
					t.Fatal(err)
				}
			case "unreadable-token":
				if err := os.Mkdir(tokenPath, 0o700); err != nil {
					t.Fatal(err)
				}
			case "store-init-failure":
				if err := os.WriteFile(tokenPath, []byte("ephemeral-startup-test-token"), 0o600); err != nil {
					t.Fatal(err)
				}
				storePath = filepath.Join(dir, "missing", "store.json")
			}
			cmd := exec.Command(binary, "-test.run=^TestStartupProcessHelper$")
			cmd.Env = append(os.Environ(), "KGMCP_TEST_STARTUP_CHILD=1", "KGMCP_LISTEN_ADDR="+addr, "KGMCP_TOKEN_FILE="+tokenPath, "KGMCP_STORE_PATH="+storePath)
			out, err := cmd.CombinedOutput()
			if tc == "store-init-failure" && !strings.Contains(string(out), "initialize local store") {
				t.Fatalf("store failure did not reach store initialization: %s", out)
			}
			if err == nil {
				t.Fatalf("startup unexpectedly succeeded: %s", out)
			}
			conn, dialErr := net.DialTimeout("tcp", addr, 150*time.Millisecond)
			if dialErr == nil {
				_ = conn.Close()
				t.Fatal("service accepted connections after startup failure")
			}
		})
	}
}

func stageArgs(requestID string, stage int, fields map[string]any) map[string]any {
	return map[string]any{"request_id": requestID, "stage": stage, "fields": fields}
}

func stage1Fields() map[string]any {
	return map[string]any{"child_name": "测试小沐", "birth_date": "2022-08-20", "gender": "女", "class_name": "小班"}
}

func stage2Fields() map[string]any {
	return map[string]any{"guardian_name": "测试家长", "guardian_relation": "母亲", "guardian_phone": "138-0000-0000", "siblings_count": 1}
}

func stage3Fields() map[string]any {
	return map[string]any{"allergy_note": "无", "health_note": "无", "pickup_person": "测试家长", "meal_preference": "普通餐"}
}

func callStage(t *testing.T, client *http.Client, endpoint, session string, id int, args map[string]any) (map[string]any, []byte) {
	t.Helper()
	resp, body := toolCall(t, client, endpoint, testBearer, session, id, "submit_stage", args)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("submit_stage status = %d, body=%s", resp.StatusCode, body)
	}
	return resultText(t, decodeToolResult(t, body)), body
}

func assertStageError(t *testing.T, body []byte, id int, message string) {
	t.Helper()
	assertRPCResultBytes(t, body, id, expectedToolError(message))
	if !strings.Contains(string(body), `"isError":true`) {
		t.Fatalf("stage failure is not flagged: body=%s", body)
	}
}

func assertNextStageFields(t *testing.T, next map[string]any, want []map[string]any) {
	t.Helper()
	fields, ok := next["fields"].([]any)
	if !ok || len(fields) != len(want) {
		t.Fatalf("next_stage fields = %#v, want %d entries", next["fields"], len(want))
	}
	for i, wantField := range want {
		got, ok := fields[i].(map[string]any)
		if !ok {
			t.Fatalf("next_stage field[%d] is malformed: %#v", i, fields[i])
		}
		if !reflect.DeepEqual(got, wantField) {
			t.Errorf("next_stage field[%d] = %#v, want %#v", i, got, wantField)
		}
	}
}

func assertReadPaths(t *testing.T, next map[string]any, want []string) {
	t.Helper()
	paths, ok := next["read_paths"].([]any)
	if !ok || len(paths) != len(want) {
		t.Fatalf("next_stage read_paths = %#v, want %v", next["read_paths"], want)
	}
	for i, wantPath := range want {
		if paths[i] != wantPath {
			t.Errorf("read_paths[%d] = %v, want %q", i, paths[i], wantPath)
		}
	}
}

func TestSubmitStageRunsThreeStagesThenFinalReceiptSupportsLookupAndNotice(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")

	first, _ := callStage(t, client, h.URL+"/mcp", session, 2, stageArgs("kg-stage-1", 1, stage1Fields()))
	flowID, ok := first["flow_id"].(string)
	if !ok || !strings.HasPrefix(flowID, "flow_") {
		t.Fatalf("stage 1 flow id is not generated: %#v", first)
	}
	if first["stage"] != float64(1) || first["status"] != "in_progress" {
		t.Fatalf("stage 1 result = %#v", first)
	}
	if first["summary"] != "阶段 1 已受理，共 4 个字段；请继续填写下一阶段。" {
		t.Fatalf("stage 1 summary = %v", first["summary"])
	}
	next, ok := first["next_stage"].(map[string]any)
	if !ok {
		t.Fatalf("stage 1 next_stage is missing: %#v", first)
	}
	if next["stage"] != float64(2) || next["title"] != "阶段 2/3 · 监护人信息" || next["submit_label"] != "确认并提交阶段 2" {
		t.Fatalf("stage 2 descriptor = %#v", next)
	}
	assertNextStageFields(t, next, []map[string]any{
		{"name": "guardian_name", "title": "监护人姓名", "type": "string", "input": "text"},
		{"name": "guardian_relation", "title": "与幼儿关系", "type": "string", "input": "choice", "options": []any{
			map[string]any{"value": "父亲", "label": "父亲"},
			map[string]any{"value": "母亲", "label": "母亲"},
			map[string]any{"value": "其他监护人", "label": "其他监护人"},
		}},
		{"name": "guardian_phone", "title": "联系电话", "type": "string", "input": "text"},
		{"name": "siblings_count", "title": "兄弟姐妹数量", "type": "number", "input": "number"},
	})
	assertReadPaths(t, next, []string{"/stage2/guardian_name", "/stage2/guardian_relation", "/stage2/guardian_phone", "/stage2/siblings_count"})
	defaults, ok := next["defaults"].(map[string]any)
	if !ok || defaults["guardian_name"] != "林海" || defaults["guardian_relation"] != "父亲" || defaults["guardian_phone"] != "138-0000-0000" || defaults["siblings_count"] != float64(1) {
		t.Fatalf("stage 2 defaults = %#v", next["defaults"])
	}

	secondArgs := stageArgs("kg-stage-2", 2, stage2Fields())
	secondArgs["flow_id"] = flowID
	second, _ := callStage(t, client, h.URL+"/mcp", session, 3, secondArgs)
	if second["flow_id"] != flowID || second["stage"] != float64(2) || second["status"] != "in_progress" {
		t.Fatalf("stage 2 result = %#v", second)
	}
	nextThree, ok := second["next_stage"].(map[string]any)
	if !ok {
		t.Fatalf("stage 2 next_stage is missing: %#v", second)
	}
	if nextThree["stage"] != float64(3) || nextThree["title"] != "阶段 3/3 · 健康与接送信息" || nextThree["submit_label"] != "确认并提交阶段 3" {
		t.Fatalf("stage 3 descriptor = %#v", nextThree)
	}
	assertNextStageFields(t, nextThree, []map[string]any{
		{"name": "allergy_note", "title": "过敏说明", "type": "string", "input": "text"},
		{"name": "health_note", "title": "健康说明", "type": "string", "input": "text"},
		{"name": "pickup_person", "title": "接送人", "type": "string", "input": "text"},
		{"name": "meal_preference", "title": "餐食偏好", "type": "string", "input": "choice", "options": []any{
			map[string]any{"value": "普通餐", "label": "普通餐"},
			map[string]any{"value": "素食", "label": "素食"},
			map[string]any{"value": "清真餐", "label": "清真餐"},
		}},
	})
	assertReadPaths(t, nextThree, []string{"/stage3/allergy_note", "/stage3/health_note", "/stage3/pickup_person", "/stage3/meal_preference"})
	defaultsThree, ok := nextThree["defaults"].(map[string]any)
	if !ok || defaultsThree["allergy_note"] != "无" || defaultsThree["health_note"] != "无" || defaultsThree["pickup_person"] != "测试家长" || defaultsThree["meal_preference"] != "普通餐" {
		t.Fatalf("stage 3 defaults = %#v", nextThree["defaults"])
	}

	thirdArgs := stageArgs("kg-stage-3", 3, stage3Fields())
	thirdArgs["flow_id"] = flowID
	third, _ := callStage(t, client, h.URL+"/mcp", session, 4, thirdArgs)
	if third["flow_id"] != flowID || third["stage"] != float64(3) || third["status"] != "completed" {
		t.Fatalf("stage 3 result = %#v", third)
	}
	if _, present := third["next_stage"]; !present || third["next_stage"] != nil {
		t.Fatalf("stage 3 next_stage must be null: %#v", third)
	}
	receipt, ok := third["final_receipt"].(map[string]any)
	if !ok {
		t.Fatalf("stage 3 final_receipt is missing: %#v", third)
	}
	enrollmentID, _ := receipt["enrollment_id"].(string)
	recipientID, _ := receipt["recipient_id"].(string)
	if !strings.HasPrefix(enrollmentID, "enr_") || recipientID != "guardian_"+enrollmentID {
		t.Fatalf("final receipt identifiers are not linked: %#v", receipt)
	}
	if receipt["flow_id"] != flowID || receipt["request_id"] != "kg-stage-3" || receipt["status"] != "completed" {
		t.Fatalf("final receipt header = %#v", receipt)
	}
	if receipt["completed_stages"] != float64(3) || receipt["completed_fields"] != float64(12) {
		t.Fatalf("final receipt counters = %#v", receipt)
	}
	if receipt["child_name"] != "测试小沐" || receipt["birth_date"] != "2022-08-20" || receipt["gender"] != "女" || receipt["class_name"] != "小班" {
		t.Fatalf("final receipt stage 1 fields = %#v", receipt)
	}
	if receipt["guardian_name"] != "测试家长" || receipt["guardian_relation"] != "母亲" || receipt["guardian_phone"] != "138-0000-0000" || receipt["siblings_count"] != float64(1) {
		t.Fatalf("final receipt stage 2 fields = %#v", receipt)
	}
	if receipt["allergy_note"] != "无" || receipt["health_note"] != "无" || receipt["pickup_person"] != "测试家长" || receipt["meal_preference"] != "普通餐" {
		t.Fatalf("final receipt stage 3 fields = %#v", receipt)
	}
	if receiptID, _ := receipt["receipt_id"].(string); !strings.HasPrefix(receiptID, "receipt_") {
		t.Fatalf("final receipt id is not generated: %#v", receipt)
	}
	if s.store.flowCount() != 1 || s.store.enrollmentCount() != 1 {
		t.Fatalf("stage 3 must write one flow and one enrollment: flows=%d enrollments=%d", s.store.flowCount(), s.store.enrollmentCount())
	}

	resp, body := toolCall(t, client, h.URL+"/mcp", testBearer, session, 5, "request_status", map[string]any{"request_id": "kg-stage-3"})
	if resp.StatusCode != http.StatusOK || strings.Contains(string(body), `"isError":true`) {
		t.Fatalf("stage 3 status lookup = %d, body=%s", resp.StatusCode, body)
	}
	looked := resultText(t, decodeToolResult(t, body))
	lookedReceipt, ok := looked["final_receipt"].(map[string]any)
	if !ok || lookedReceipt["enrollment_id"] != enrollmentID {
		t.Fatalf("request_status lost the final receipt: %#v", looked)
	}

	resp, body = toolCall(t, client, h.URL+"/mcp", testBearer, session, 6, "parent_notice_send", map[string]any{
		"request_id": "kg-notice-1", "enrollment_id": enrollmentID, "recipient_id": recipientID, "body": "合成通知",
	})
	if resp.StatusCode != http.StatusOK || strings.Contains(string(body), `"isError":true`) {
		t.Fatalf("notice for staged enrollment = %d, body=%s", resp.StatusCode, body)
	}
	if s.store.inboxCount() != 1 {
		t.Fatalf("staged enrollment notice was not stored: %d notices", s.store.inboxCount())
	}
}

func TestSubmitStageRejectsInvalidStageOrderAndFlowIdentifiers(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")

	for _, stage := range []int{0, 4, 9} {
		id := 100 + stage
		_, body := callStage(t, client, h.URL+"/mcp", session, id, stageArgs(fmt.Sprintf("kg-bad-stage-%d", stage), stage, stage1Fields()))
		assertStageError(t, body, id, "stage must be 1, 2, or 3")
	}
	withFlow := stageArgs("kg-stage-1-with-flow", 1, stage1Fields())
	withFlow["flow_id"] = "flow_whatever"
	_, body := callStage(t, client, h.URL+"/mcp", session, 10, withFlow)
	assertStageError(t, body, 10, "flow_id must be omitted for stage 1")
	_, body = callStage(t, client, h.URL+"/mcp", session, 11, stageArgs("kg-stage-2-missing-flow", 2, stage2Fields()))
	assertStageError(t, body, 11, "flow_id is required for stage 2 and 3")
	unknownFlow := stageArgs("kg-stage-2-unknown-flow", 2, stage2Fields())
	unknownFlow["flow_id"] = "flow_missing"
	_, body = callStage(t, client, h.URL+"/mcp", session, 12, unknownFlow)
	assertStageError(t, body, 12, "flow_id is not found")

	first, _ := callStage(t, client, h.URL+"/mcp", session, 13, stageArgs("kg-order-1", 1, stage1Fields()))
	flowID, _ := first["flow_id"].(string)
	skipped := stageArgs("kg-order-3", 3, stage3Fields())
	skipped["flow_id"] = flowID
	_, body = callStage(t, client, h.URL+"/mcp", session, 14, skipped)
	assertStageError(t, body, 14, "stage is out of order; expected stage 2")

	secondArgs := stageArgs("kg-order-2", 2, stage2Fields())
	secondArgs["flow_id"] = flowID
	if second, _ := callStage(t, client, h.URL+"/mcp", session, 15, secondArgs); second["status"] != "in_progress" {
		t.Fatalf("stage 2 was not accepted: %#v", second)
	}
	thirdArgs := stageArgs("kg-order-3", 3, stage3Fields())
	thirdArgs["flow_id"] = flowID
	if third, _ := callStage(t, client, h.URL+"/mcp", session, 16, thirdArgs); third["status"] != "completed" {
		t.Fatalf("stage 3 was not accepted: %#v", third)
	}
	repeat := stageArgs("kg-order-3-again", 3, stage3Fields())
	repeat["flow_id"] = flowID
	_, body = callStage(t, client, h.URL+"/mcp", session, 17, repeat)
	assertStageError(t, body, 17, "flow is already completed")

	if s.store.requestCount() != 3 || s.store.flowCount() != 1 || s.store.enrollmentCount() != 1 {
		t.Fatalf("failed stages changed stored records: requests=%d flows=%d enrollments=%d", s.store.requestCount(), s.store.flowCount(), s.store.enrollmentCount())
	}
}

func TestSubmitStageRejectsWrongFieldSetsTypesAndValues(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")

	missing := stage1Fields()
	delete(missing, "gender")
	_, body := callStage(t, client, h.URL+"/mcp", session, 2, stageArgs("kg-fields-missing", 1, missing))
	assertStageError(t, body, 2, "fields must contain exactly child_name, birth_date, gender, class_name for stage 1")
	extra := stage1Fields()
	extra["nickname"] = "小沐"
	_, body = callStage(t, client, h.URL+"/mcp", session, 3, stageArgs("kg-fields-extra", 1, extra))
	assertStageError(t, body, 3, "fields must contain exactly child_name, birth_date, gender, class_name for stage 1")
	typed := stage1Fields()
	typed["child_name"] = 42
	_, body = callStage(t, client, h.URL+"/mcp", session, 4, stageArgs("kg-fields-type", 1, typed))
	assertStageError(t, body, 4, "field child_name must be a string")
	blank := stage1Fields()
	blank["child_name"] = "   "
	_, body = callStage(t, client, h.URL+"/mcp", session, 5, stageArgs("kg-fields-blank", 1, blank))
	assertStageError(t, body, 5, "field child_name must be a string")
	enum := stage1Fields()
	enum["gender"] = "其他"
	_, body = callStage(t, client, h.URL+"/mcp", session, 6, stageArgs("kg-fields-enum", 1, enum))
	assertStageError(t, body, 6, "field gender must be one of 男, 女")
	class := stage1Fields()
	class["class_name"] = "学前班"
	_, body = callStage(t, client, h.URL+"/mcp", session, 7, stageArgs("kg-fields-class", 1, class))
	assertStageError(t, body, 7, "field class_name must be one of 小班, 中班, 大班")
	date := stage1Fields()
	date["birth_date"] = "2022/08/20"
	_, body = callStage(t, client, h.URL+"/mcp", session, 8, stageArgs("kg-fields-date", 1, date))
	assertStageError(t, body, 8, "birth_date must use YYYY-MM-DD")

	first, _ := callStage(t, client, h.URL+"/mcp", session, 9, stageArgs("kg-fields-valid-1", 1, stage1Fields()))
	flowID, _ := first["flow_id"].(string)
	stringCount := stageArgs("kg-fields-string-count", 2, stage2Fields())
	stringCount["fields"].(map[string]any)["siblings_count"] = "1"
	stringCount["flow_id"] = flowID
	_, body = callStage(t, client, h.URL+"/mcp", session, 10, stringCount)
	assertStageError(t, body, 10, "field siblings_count must be a number")
	negative := stageArgs("kg-fields-negative-count", 2, stage2Fields())
	negative["fields"].(map[string]any)["siblings_count"] = -1
	negative["flow_id"] = flowID
	_, body = callStage(t, client, h.URL+"/mcp", session, 11, negative)
	assertStageError(t, body, 11, "field siblings_count must be a number")
	fraction := stageArgs("kg-fields-fraction-count", 2, stage2Fields())
	fraction["fields"].(map[string]any)["siblings_count"] = 1.5
	fraction["flow_id"] = flowID
	_, body = callStage(t, client, h.URL+"/mcp", session, 12, fraction)
	assertStageError(t, body, 12, "field siblings_count must be a number")
	relation := stageArgs("kg-fields-relation", 2, stage2Fields())
	relation["fields"].(map[string]any)["guardian_relation"] = "祖父"
	relation["flow_id"] = flowID
	_, body = callStage(t, client, h.URL+"/mcp", session, 13, relation)
	assertStageError(t, body, 13, "field guardian_relation must be one of 父亲, 母亲, 其他监护人")
	phone := stageArgs("kg-fields-phone", 2, stage2Fields())
	phone["fields"].(map[string]any)["guardian_phone"] = 13800000000
	phone["flow_id"] = flowID
	_, body = callStage(t, client, h.URL+"/mcp", session, 14, phone)
	assertStageError(t, body, 14, "field guardian_phone must be a string")
	emptyFlow := stageArgs("kg-fields-empty-flow", 2, stage2Fields())
	emptyFlow["flow_id"] = "   "
	_, body = callStage(t, client, h.URL+"/mcp", session, 15, emptyFlow)
	assertStageError(t, body, 15, "flow_id is required for stage 2 and 3")

	if s.store.requestCount() != 1 || s.store.flowCount() != 1 || s.store.enrollmentCount() != 0 {
		t.Fatalf("invalid fields changed stored records: requests=%d flows=%d enrollments=%d", s.store.requestCount(), s.store.flowCount(), s.store.enrollmentCount())
	}
}

func TestSubmitStageReplaysSameKeyAndRejectsDifferentPayloadForSameKey(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")

	first, _ := callStage(t, client, h.URL+"/mcp", session, 2, stageArgs("kg-replay", 1, stage1Fields()))
	replay, _ := callStage(t, client, h.URL+"/mcp", session, 3, stageArgs("kg-replay", 1, stage1Fields()))
	if first["flow_id"] != replay["flow_id"] {
		t.Fatalf("replay created a second flow: first=%v replay=%v", first["flow_id"], replay["flow_id"])
	}
	if s.store.flowCount() != 1 || s.store.requestCount() != 1 {
		t.Fatalf("replay changed stored records: flows=%d requests=%d", s.store.flowCount(), s.store.requestCount())
	}
	changed := stage1Fields()
	changed["child_name"] = "另一位幼儿"
	_, body := callStage(t, client, h.URL+"/mcp", session, 4, stageArgs("kg-replay", 1, changed))
	assertStageError(t, body, 4, "request_id is already owned by a different request")
	otherTool := enrollArgs("kg-replay", "Child", "Guardian")
	_, body = toolCall(t, client, h.URL+"/mcp", testBearer, session, 5, "student_enroll", otherTool)
	assertRPCResultBytes(t, body, 5, expectedToolError("request_id is already owned by a different request"))
	if s.store.flowCount() != 1 || s.store.enrollmentCount() != 0 {
		t.Fatalf("conflicting payload changed stored records: flows=%d enrollments=%d", s.store.flowCount(), s.store.enrollmentCount())
	}
}

func TestSubmitStageReplayReturnsStoredResultBeforeStageValidation(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")

	first, _ := callStage(t, client, h.URL+"/mcp", session, 2, stageArgs("kg-replay-order-1", 1, stage1Fields()))
	flowID, _ := first["flow_id"].(string)
	secondArgs := stageArgs("kg-replay-order-2", 2, stage2Fields())
	secondArgs["flow_id"] = flowID
	if second, _ := callStage(t, client, h.URL+"/mcp", session, 3, secondArgs); second["status"] != "in_progress" {
		t.Fatalf("stage 2 was not accepted: %#v", second)
	}
	thirdArgs := stageArgs("kg-replay-order-3", 3, stage3Fields())
	thirdArgs["flow_id"] = flowID
	if third, _ := callStage(t, client, h.URL+"/mcp", session, 4, thirdArgs); third["status"] != "completed" {
		t.Fatalf("stage 3 was not accepted: %#v", third)
	}
	replay, _ := callStage(t, client, h.URL+"/mcp", session, 5, secondArgs)
	if replay["stage"] != float64(2) || replay["status"] != "in_progress" || replay["flow_id"] != flowID {
		t.Fatalf("replay of an accepted stage did not return the stored result: %#v", replay)
	}
	if s.store.requestCount() != 3 || s.store.flowCount() != 1 || s.store.enrollmentCount() != 1 {
		t.Fatalf("replay changed stored records: requests=%d flows=%d enrollments=%d", s.store.requestCount(), s.store.flowCount(), s.store.enrollmentCount())
	}
}

func TestSubmitStageKeepsExactNumberValuesForSiblingCount(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")

	first, _ := callStage(t, client, h.URL+"/mcp", session, 2, stageArgs("kg-number-1", 1, stage1Fields()))
	flowID, _ := first["flow_id"].(string)
	secondArgs := stageArgs("kg-number-2", 2, stage2Fields())
	secondArgs["fields"].(map[string]any)["siblings_count"] = 9007199254740993
	secondArgs["flow_id"] = flowID
	if second, _ := callStage(t, client, h.URL+"/mcp", session, 3, secondArgs); second["status"] != "in_progress" {
		t.Fatalf("stage 2 was not accepted: %#v", second)
	}
	thirdArgs := stageArgs("kg-number-3", 3, stage3Fields())
	thirdArgs["flow_id"] = flowID
	third, body := callStage(t, client, h.URL+"/mcp", session, 4, thirdArgs)
	if !strings.Contains(string(body), "9007199254740993") {
		t.Fatalf("final receipt lost number fidelity: %s", body)
	}
	receipt, ok := third["final_receipt"].(map[string]any)
	if !ok || receipt["siblings_count"] != float64(9007199254740993) {
		t.Fatalf("final receipt sibling count = %#v", third["final_receipt"])
	}
}

func TestSubmitStageKeepsExactNumbersAcrossRestartReplayAndStatus(t *testing.T) {
	path := filepath.Join(t.TempDir(), "store.json")
	st, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	h := httptest.NewServer(newServer(testBearer, st))
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")
	first, _ := callStage(t, client, h.URL+"/mcp", session, 2, stageArgs("kg-precision-1", 1, stage1Fields()))
	flowID, _ := first["flow_id"].(string)
	secondArgs := stageArgs("kg-precision-2", 2, stage2Fields())
	secondArgs["fields"].(map[string]any)["siblings_count"] = json.RawMessage("9007199254740993")
	secondArgs["flow_id"] = flowID
	if second, _ := callStage(t, client, h.URL+"/mcp", session, 3, secondArgs); second["status"] != "in_progress" {
		t.Fatalf("stage 2 was not accepted: %#v", second)
	}
	h.Close()

	reopened, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	restarted := httptest.NewServer(newServer(testBearer, reopened))
	defer restarted.Close()
	restartedSession := initialize(t, restarted.Client(), restarted.URL+"/mcp")
	thirdArgs := stageArgs("kg-precision-3", 3, stage3Fields())
	thirdArgs["flow_id"] = flowID
	third, body := callStage(t, restarted.Client(), restarted.URL+"/mcp", restartedSession, 2, thirdArgs)
	if !strings.Contains(string(body), "9007199254740993") {
		t.Fatalf("resumed stage 3 lost number fidelity: %s", body)
	}
	receipt, ok := third["final_receipt"].(map[string]any)
	if !ok || receipt["siblings_count"] != float64(9007199254740993) {
		t.Fatalf("final receipt sibling count = %#v", third["final_receipt"])
	}
	resp, body := toolCall(t, restarted.Client(), restarted.URL+"/mcp", testBearer, restartedSession, 3, "request_status", map[string]any{"request_id": "kg-precision-3"})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "9007199254740993") {
		t.Fatalf("status lookup lost number fidelity: %d %s", resp.StatusCode, body)
	}
	_, body = callStage(t, restarted.Client(), restarted.URL+"/mcp", restartedSession, 4, thirdArgs)
	if !strings.Contains(string(body), "9007199254740993") {
		t.Fatalf("replayed stage 3 lost number fidelity: %s", body)
	}
}

func TestSubmitStageAcceptsIntegralCountsWrittenAsDecimals(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")

	for index, literal := range []string{"1.0", "1e0"} {
		first, _ := callStage(t, client, h.URL+"/mcp", session, 10+index*4, stageArgs(fmt.Sprintf("kg-decimal-%d-1", index), 1, stage1Fields()))
		flowID, _ := first["flow_id"].(string)
		secondArgs := stageArgs(fmt.Sprintf("kg-decimal-%d-2", index), 2, stage2Fields())
		secondArgs["fields"].(map[string]any)["siblings_count"] = json.RawMessage(literal)
		secondArgs["flow_id"] = flowID
		if second, _ := callStage(t, client, h.URL+"/mcp", session, 11+index*4, secondArgs); second["status"] != "in_progress" {
			t.Fatalf("stage 2 with count %s was rejected: %#v", literal, second)
		}
		thirdArgs := stageArgs(fmt.Sprintf("kg-decimal-%d-3", index), 3, stage3Fields())
		thirdArgs["flow_id"] = flowID
		third, _ := callStage(t, client, h.URL+"/mcp", session, 12+index*4, thirdArgs)
		receipt, ok := third["final_receipt"].(map[string]any)
		if !ok || receipt["siblings_count"] != float64(1) {
			t.Fatalf("count %s was not stored as one sibling: %#v", literal, third["final_receipt"])
		}
	}
}

func TestSubmitStageRejectsAnyExplicitFlowIDOnStageOne(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")

	cases := []struct {
		name  string
		flow  any
		stage int
	}{
		{"null", nil, 2},
		{"empty", "", 3},
		{"blank", "   ", 4},
		{"value", "flow_existing", 5},
	}
	for _, tc := range cases {
		args := stageArgs("kg-explicit-"+tc.name, 1, stage1Fields())
		args["flow_id"] = tc.flow
		_, body := callStage(t, client, h.URL+"/mcp", session, tc.stage, args)
		assertStageError(t, body, tc.stage, "flow_id must be omitted for stage 1")
	}
	if s.store.requestCount() != 0 || s.store.flowCount() != 0 {
		t.Fatalf("stage 1 with an explicit flow_id changed stored records: requests=%d flows=%d", s.store.requestCount(), s.store.flowCount())
	}
	numeric := stageArgs("kg-numeric-flow", 1, stage1Fields())
	numeric["flow_id"] = 42
	_, body := callStage(t, client, h.URL+"/mcp", session, 6, numeric)
	assertStageError(t, body, 6, "invalid tool arguments")
}

func TestSubmitStageDistinguishesMissingFlowIDFromExplicitValue(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")

	if _, body := callStage(t, client, h.URL+"/mcp", session, 2, stageArgs("kg-absent-flow", 1, stage1Fields())); strings.Contains(string(body), `"isError":true`) {
		t.Fatalf("stage 1 without flow_id was rejected: %s", body)
	}
	conflict := stageArgs("kg-absent-flow", 1, stage1Fields())
	conflict["flow_id"] = ""
	_, body := callStage(t, client, h.URL+"/mcp", session, 3, conflict)
	assertStageError(t, body, 3, "request_id is already owned by a different request")
	if s.store.flowCount() != 1 || s.store.requestCount() != 1 {
		t.Fatalf("explicit flow_id on a used key changed stored records: requests=%d flows=%d", s.store.requestCount(), s.store.flowCount())
	}
}

func TestSubmitStageRejectsOutOfRangeCountsWithoutExpandingThem(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")

	first, _ := callStage(t, client, h.URL+"/mcp", session, 2, stageArgs("kg-range-1", 1, stage1Fields()))
	flowID, _ := first["flow_id"].(string)

	shortExponent := stageArgs("kg-range-short-exponent", 2, stage2Fields())
	shortExponent["fields"].(map[string]any)["siblings_count"] = json.RawMessage("1e1000000")
	shortExponent["flow_id"] = flowID
	_, body := callStage(t, client, h.URL+"/mcp", session, 3, shortExponent)
	assertStageError(t, body, 3, "field siblings_count must be a number")

	longText := stageArgs("kg-range-long-text", 2, stage2Fields())
	longText["fields"].(map[string]any)["siblings_count"] = json.RawMessage("1234567890123456789012345678901234567890123456789012345678901234567890123456789")
	longText["flow_id"] = flowID
	_, body = callStage(t, client, h.URL+"/mcp", session, 4, longText)
	assertStageError(t, body, 4, "field siblings_count must be a number")

	negative := stageArgs("kg-range-negative", 2, stage2Fields())
	negative["fields"].(map[string]any)["siblings_count"] = json.RawMessage("-1")
	negative["flow_id"] = flowID
	_, body = callStage(t, client, h.URL+"/mcp", session, 5, negative)
	assertStageError(t, body, 5, "field siblings_count must be a number")

	if s.store.requestCount() != 1 || s.store.flowCount() != 1 {
		t.Fatalf("rejected counts changed stored records: requests=%d flows=%d", s.store.requestCount(), s.store.flowCount())
	}
}

func TestSubmitStageAcceptsCountsWithinBounds(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")

	cases := []struct {
		name    string
		literal string
		want    string
	}{
		{"negative zero", "-0", "0"},
		{"nineteen digits", "1234567890123456789", "1234567890123456789"},
		{"forty digits", "1234567890123456789012345678901234567890", "1234567890123456789012345678901234567890"},
		{"exponent", "1e18", "1000000000000000000"},
	}
	for index, tc := range cases {
		first, _ := callStage(t, client, h.URL+"/mcp", session, 10+index*4, stageArgs(fmt.Sprintf("kg-bounds-%d-1", index), 1, stage1Fields()))
		flowID, _ := first["flow_id"].(string)
		secondArgs := stageArgs(fmt.Sprintf("kg-bounds-%d-2", index), 2, stage2Fields())
		secondArgs["fields"].(map[string]any)["siblings_count"] = json.RawMessage(tc.literal)
		secondArgs["flow_id"] = flowID
		if second, _ := callStage(t, client, h.URL+"/mcp", session, 11+index*4, secondArgs); second["status"] != "in_progress" {
			t.Fatalf("count %s was rejected: %#v", tc.literal, second)
		}
		thirdArgs := stageArgs(fmt.Sprintf("kg-bounds-%d-3", index), 3, stage3Fields())
		thirdArgs["flow_id"] = flowID
		_, body := callStage(t, client, h.URL+"/mcp", session, 12+index*4, thirdArgs)
		if !strings.Contains(string(body), `"siblings_count":`+tc.want) {
			t.Fatalf("count %s was not stored as %s: %s", tc.literal, tc.want, body)
		}
	}
}

func TestSubmitStageDoesNotExpandShortExponentsInOtherFields(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")

	args := stageArgs("kg-other-field", 1, stage1Fields())
	args["fields"].(map[string]any)["child_name"] = json.RawMessage("1e1000000")
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	_, body := callStage(t, client, h.URL+"/mcp", session, 2, args)
	runtime.ReadMemStats(&after)
	assertStageError(t, body, 2, "field child_name must be a string")
	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 1<<20 {
		t.Fatalf("a short exponent in another field expanded into %d bytes", allocated)
	}
	if s.store.requestCount() != 0 || s.store.flowCount() != 0 {
		t.Fatalf("rejected request changed stored records: requests=%d flows=%d", s.store.requestCount(), s.store.flowCount())
	}
}

func TestSubmitStageKeepsLegacyStoreWithoutFlowsReadableAndNotifiable(t *testing.T) {
	path := filepath.Join(t.TempDir(), "store.json")
	st, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	h := httptest.NewServer(newServer(testBearer, st))
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")
	_, body := toolCall(t, client, h.URL+"/mcp", testBearer, session, 2, "student_enroll", enrollArgs("legacy-enroll", "旧记录幼儿", "旧记录家长"))
	if strings.Contains(string(body), `"isError":true`) {
		t.Fatalf("legacy enrollment failed: %s", body)
	}
	legacy := resultText(t, decodeToolResult(t, body))
	h.Close()

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var legacyState map[string]any
	if err := json.Unmarshal(raw, &legacyState); err != nil {
		t.Fatal(err)
	}
	delete(legacyState, "flows")
	encoded, err := json.Marshal(legacyState)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, encoded, 0o600); err != nil {
		t.Fatal(err)
	}

	reopened, err := openStore(path)
	if err != nil {
		t.Fatalf("legacy store without flows was rejected: %v", err)
	}
	if reopened.flowCount() != 0 {
		t.Fatalf("legacy store must start with no flows: %d", reopened.flowCount())
	}
	restarted := httptest.NewServer(newServer(testBearer, reopened))
	defer restarted.Close()
	restartedSession := initialize(t, restarted.Client(), restarted.URL+"/mcp")
	resp, body := toolCall(t, restarted.Client(), restarted.URL+"/mcp", testBearer, restartedSession, 2, "request_status", map[string]any{"request_id": "legacy-enroll"})
	if resp.StatusCode != http.StatusOK || strings.Contains(string(body), `"isError":true`) {
		t.Fatalf("legacy record is not readable after restart: %d %s", resp.StatusCode, body)
	}
	resp, body = toolCall(t, restarted.Client(), restarted.URL+"/mcp", testBearer, restartedSession, 3, "parent_notice_send", map[string]any{
		"request_id": "legacy-notice", "enrollment_id": legacy["enrollment_id"], "recipient_id": legacy["recipient_id"], "body": "旧记录通知",
	})
	if resp.StatusCode != http.StatusOK || strings.Contains(string(body), `"isError":true`) {
		t.Fatalf("legacy record is not notifiable after restart: %d %s", resp.StatusCode, body)
	}
	if reopened.inboxCount() != 1 {
		t.Fatalf("legacy notice was not stored: %d", reopened.inboxCount())
	}
	staged, _ := callStage(t, restarted.Client(), restarted.URL+"/mcp", restartedSession, 4, stageArgs("legacy-stage-1", 1, stage1Fields()))
	if flowID, _ := staged["flow_id"].(string); !strings.HasPrefix(flowID, "flow_") {
		t.Fatalf("stage 1 on a legacy store did not create a flow: %#v", staged)
	}
}

func TestSubmitStageContinuesExistingFlowAfterRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "store.json")
	st, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	h := httptest.NewServer(newServer(testBearer, st))
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")
	first, _ := callStage(t, client, h.URL+"/mcp", session, 2, stageArgs("restart-stage-1", 1, stage1Fields()))
	flowID, _ := first["flow_id"].(string)
	h.Close()

	reopened, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	restarted := httptest.NewServer(newServer(testBearer, reopened))
	defer restarted.Close()
	restartedSession := initialize(t, restarted.Client(), restarted.URL+"/mcp")
	secondArgs := stageArgs("restart-stage-2", 2, stage2Fields())
	secondArgs["flow_id"] = flowID
	second, _ := callStage(t, restarted.Client(), restarted.URL+"/mcp", restartedSession, 2, secondArgs)
	if second["stage"] != float64(2) || second["status"] != "in_progress" {
		t.Fatalf("stage 2 did not continue after restart: %#v", second)
	}
	thirdArgs := stageArgs("restart-stage-3", 3, stage3Fields())
	thirdArgs["flow_id"] = flowID
	third, _ := callStage(t, restarted.Client(), restarted.URL+"/mcp", restartedSession, 3, thirdArgs)
	if third["status"] != "completed" {
		t.Fatalf("stage 3 did not complete after restart: %#v", third)
	}
	if reopened.flowCount() != 1 || reopened.enrollmentCount() != 1 {
		t.Fatalf("restarted flow state is wrong: flows=%d enrollments=%d", reopened.flowCount(), reopened.enrollmentCount())
	}
}

func TestSubmitStageRequiresValidBearerToken(t *testing.T) {
	s := newTestServer(t)
	h := httptest.NewServer(s)
	defer h.Close()
	client := h.Client()
	session := initialize(t, client, h.URL+"/mcp")
	payload, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": map[string]any{"name": "submit_stage", "arguments": stageArgs("kg-unauthorized", 1, stage1Fields())}})
	if err != nil {
		t.Fatal(err)
	}
	for _, token := range []string{"", "wrong-token"} {
		req, err := http.NewRequest(http.MethodPost, h.URL+"/mcp", bytes.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		req.Header.Set("Mcp-Session-Id", session)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != http.StatusUnauthorized || string(body) != "unauthorized\n" {
			t.Fatalf("unauthorized submit_stage response = %d %q", resp.StatusCode, body)
		}
	}
	if s.store.requestCount() != 0 || s.store.flowCount() != 0 {
		t.Fatalf("unauthorized submit_stage changed stored records: requests=%d flows=%d", s.store.requestCount(), s.store.flowCount())
	}
}

func TestStartupProcessHelper(t *testing.T) {
	if os.Getenv("KGMCP_TEST_STARTUP_CHILD") != "1" {
		return
	}
	if err := run(); err != nil {
		_, _ = io.WriteString(os.Stderr, err.Error())
		os.Exit(23)
	}
	os.Exit(0)
}
