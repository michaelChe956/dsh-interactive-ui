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
	wantTools := []string{"student_enroll", "parent_notice_send", "request_status"}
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
