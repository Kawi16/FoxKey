package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/godbus/dbus/v5"
)

func frame(t *testing.T, v any) []byte {
	t.Helper()
	var b bytes.Buffer
	if err := writeMessage(&b, v); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func rawFrame(body string) []byte {
	b := make([]byte, 4+len(body))
	binary.NativeEndian.PutUint32(b, uint32(len(body)))
	copy(b[4:], body)
	return b
}

func TestFramingRoundTrip(t *testing.T) {
	buf := bytes.NewReader(frame(t, outMsg{T: "pong", Version: "1.2.3"}))
	var got outMsg
	if err := readMessage(buf, &got); err != nil {
		t.Fatal(err)
	}
	if got.T != "pong" || got.Version != "1.2.3" {
		t.Fatalf("got %+v", got)
	}
	if err := readMessage(buf, &got); !errors.Is(err, io.EOF) {
		t.Fatalf("want EOF, got %v", err)
	}
}

func TestFramingErrors(t *testing.T) {
	big := make([]byte, 4)
	binary.NativeEndian.PutUint32(big, maxInMessage+1)
	cases := map[string][]byte{
		"too large":           big,
		"short header":        {1, 0},
		"truncated body":      rawFrame(`{"t":"ping"}`)[:8],
		"invalid JSON":        rawFrame(`{"t":`),
		"data after the JSON": rawFrame(`{"t":"ping"}{"t":"scan"}`),
		"wrong type for t":    rawFrame(`{"t":5}`),
	}
	for name, in := range cases {
		var m inMsg
		err := readMessage(bytes.NewReader(in), &m)
		if err == nil || errors.Is(err, io.EOF) {
			t.Errorf("%s: want error, got %v", name, err)
		}
	}
}

func sdVariant(m map[string]any) dbus.Variant {
	sd := map[string]dbus.Variant{}
	for k, v := range m {
		sd[k] = dbus.MakeVariant(v)
	}
	return dbus.MakeVariant(sd)
}

func TestFidoServiceData(t *testing.T) {
	good := bytes.Repeat([]byte{0xAB}, 20)
	good2 := bytes.Repeat([]byte{0xCD}, 20)
	v := sdVariant(map[string]any{
		"0000fff9-0000-1000-8000-00805f9b34fb": good,
		"0000FDE2-0000-1000-8000-00805F9B34FB": good2,
		"0000feaa-0000-1000-8000-00805f9b34fb": good,
		"0000fde2-0000-1000-8000-00805f9b34fc": good,
		"0000fff9-0000-1000-8000-00805f9b34fa": bytes.Repeat([]byte{1}, 19),
	})
	got := fidoServiceData(v)
	if len(got) != 2 || !bytes.Equal(got[0], good2) || !bytes.Equal(got[1], good) {
		t.Fatalf("got %x", got)
	}

	short := sdVariant(map[string]any{"0000fff9-0000-1000-8000-00805f9b34fb": good[:19]})
	long := sdVariant(map[string]any{"0000fff9-0000-1000-8000-00805f9b34fb": append(good, 0)})
	notBytes := sdVariant(map[string]any{"0000fff9-0000-1000-8000-00805f9b34fb": "hello"})
	for _, v := range []dbus.Variant{short, long, notBytes, dbus.MakeVariant(uint32(3))} {
		if got := fidoServiceData(v); len(got) != 0 {
			t.Errorf("want nothing, got %x", got)
		}
	}
}

type fakeScanner struct {
	startErr error
	emit     func([]byte)
	fail     func(*BLEError)
	started  chan struct{}
	mu       sync.Mutex
	stops    int
}

func (f *fakeScanner) Start(emit func([]byte), fail func(*BLEError)) error {
	if f.startErr != nil {
		return f.startErr
	}
	f.emit, f.fail = emit, fail
	close(f.started)
	return nil
}

func (f *fakeScanner) Stop() { f.mu.Lock(); f.stops++; f.mu.Unlock() }

type session struct {
	t    *testing.T
	in   *io.PipeWriter
	out  *io.PipeReader
	done chan error
}

func startSession(t *testing.T, sc Scanner, life time.Duration) *session {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	s := &session{t: t, in: inW, out: outR, done: make(chan error, 1)}
	go func() {
		err := run(inR, outW, func() Scanner { return sc }, life)
		outW.Close()
		s.done <- err
	}()
	return s
}

func (s *session) send(v any) {
	s.t.Helper()
	if _, err := s.in.Write(frame(s.t, v)); err != nil {
		s.t.Fatal(err)
	}
}

func (s *session) recv() outMsg {
	s.t.Helper()
	ch := make(chan outMsg, 1)
	errc := make(chan error, 1)
	go func() {
		var m outMsg
		if err := readMessage(s.out, &m); err != nil {
			errc <- err
			return
		}
		ch <- m
	}()
	select {
	case m := <-ch:
		return m
	case err := <-errc:
		s.t.Fatalf("read: %v", err)
	case <-time.After(3 * time.Second):
		s.t.Fatal("no reply from the bridge")
	}
	return outMsg{}
}

func (s *session) wait() error {
	s.t.Helper()
	select {
	case err := <-s.done:
		return err
	case <-time.After(3 * time.Second):
		s.t.Fatal("the bridge did not exit")
	}
	return nil
}

func TestPingPong(t *testing.T) {
	s := startSession(t, nil, time.Minute)
	s.send(inMsg{T: "ping"})
	if m := s.recv(); m.T != "pong" || m.Version != version {
		t.Fatalf("got %+v", m)
	}
	s.in.Close()
	if err := s.wait(); err != nil {
		t.Fatal(err)
	}
}

func TestScanForwardsAdverts(t *testing.T) {
	f := &fakeScanner{started: make(chan struct{})}
	s := startSession(t, f, time.Minute)
	s.send(inMsg{T: "scan"})
	if m := s.recv(); m.T != "scanning" {
		t.Fatalf("got %+v", m)
	}
	<-f.started
	adv := bytes.Repeat([]byte{0xFB}, 20)
	go f.emit(adv)
	m := s.recv()
	data, err := base64.RawURLEncoding.DecodeString(m.Data)
	if m.T != "adv" || err != nil || !bytes.Equal(data, adv) {
		t.Fatalf("got %+v (%v)", m, err)
	}
	go f.fail(&BLEError{Code: "powered_off", Detail: "hci0"})
	if m := s.recv(); m.T != "error" || m.Code != "powered_off" {
		t.Fatalf("got %+v", m)
	}
	s.send(inMsg{T: "stop"})
	s.in.Close()
	if err := s.wait(); err != nil {
		t.Fatal(err)
	}
	if f.stops != 1 {
		t.Fatalf("Stop called %d times", f.stops)
	}
}

func TestScanStartError(t *testing.T) {
	f := &fakeScanner{startErr: &BLEError{Code: "no_adapter", Detail: "x"}}
	s := startSession(t, f, time.Minute)
	s.send(inMsg{T: "scan"})
	if m := s.recv(); m.T != "error" || m.Code != "no_adapter" {
		t.Fatalf("got %+v", m)
	}
	s.in.Close()
	s.wait()
}

func TestStopOnDisconnect(t *testing.T) {
	f := &fakeScanner{started: make(chan struct{})}
	s := startSession(t, f, time.Minute)
	s.send(inMsg{T: "scan"})
	s.recv()
	s.in.Close()
	s.wait()
	if f.stops != 1 {
		t.Fatalf("Stop called %d times", f.stops)
	}
}

func TestUnknownCommandRejected(t *testing.T) {
	s := startSession(t, nil, time.Minute)
	s.send(inMsg{T: "exec"})
	if m := s.recv(); m.T != "error" || m.Code != "bad_request" {
		t.Fatalf("got %+v", m)
	}
	if err := s.wait(); err == nil || !strings.Contains(err.Error(), "unknown") {
		t.Fatalf("want error, got %v", err)
	}
}

func TestOversizeRejected(t *testing.T) {
	s := startSession(t, nil, time.Minute)
	hdr := make([]byte, 4)
	binary.NativeEndian.PutUint32(hdr, maxInMessage+1)
	go s.in.Write(hdr)
	if m := s.recv(); m.T != "error" || m.Code != "bad_request" {
		t.Fatalf("got %+v", m)
	}
	if err := s.wait(); err == nil {
		t.Fatal("want error")
	}
}

func TestLifetime(t *testing.T) {
	f := &fakeScanner{started: make(chan struct{})}
	s := startSession(t, f, 200*time.Millisecond)
	s.send(inMsg{T: "scan"})
	s.recv()
	if err := s.wait(); err != nil {
		t.Fatal(err)
	}
	if f.stops != 1 {
		t.Fatalf("Stop called %d times", f.stops)
	}
}
