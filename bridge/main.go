package main

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"
	"time"
)

var version = "0.3.0"

const lifetime = 6 * time.Minute

type Scanner interface {
	Start(emit func([]byte), fail func(*BLEError)) error
	Stop()
}

type BLEError struct {
	Code   string
	Detail string
}

func (e *BLEError) Error() string { return e.Code + ": " + e.Detail }

type outMsg struct {
	T       string `json:"t"`
	Version string `json:"version,omitempty"`
	Data    string `json:"data,omitempty"`
	Code    string `json:"code,omitempty"`
	Detail  string `json:"detail,omitempty"`
}

type inMsg struct {
	T string `json:"t"`
}

func main() {
	for _, a := range os.Args[1:] {
		switch a {
		case "--version", "-v":
			fmt.Println("foxkey-bridge", version)
			return
		case "--help", "-h":
			fmt.Println("foxkey-bridge", version, "- native messaging host for the FoxKey extension.")
			fmt.Println("Firefox starts it; you don't need to run it yourself. Options: --version")
			return
		}
	}
	err := run(os.Stdin, os.Stdout, func() Scanner { return newBlueZScanner() }, lifetime)
	if err != nil {
		fmt.Fprintln(os.Stderr, "foxkey-bridge:", err)
		os.Exit(1)
	}
}

func run(in io.Reader, out io.Writer, newScanner func() Scanner, maxLife time.Duration) error {
	var wmu sync.Mutex
	send := func(m outMsg) {
		wmu.Lock()
		defer wmu.Unlock()
		_ = writeMessage(out, m)
	}

	type readResult struct {
		msg inMsg
		err error
	}
	reads := make(chan readResult)
	go func() {
		for {
			var m inMsg
			err := readMessage(in, &m)
			reads <- readResult{m, err}
			if err != nil {
				return
			}
		}
	}()

	var scanner Scanner
	stopScan := func() {
		if scanner != nil {
			scanner.Stop()
			scanner = nil
		}
	}
	defer stopScan()

	deadline := time.NewTimer(maxLife)
	defer deadline.Stop()

	for {
		select {
		case <-deadline.C:
			return nil
		case r := <-reads:
			if errors.Is(r.err, io.EOF) {
				return nil
			}
			if r.err != nil {
				send(outMsg{T: "error", Code: "bad_request", Detail: r.err.Error()})
				return r.err
			}
			switch r.msg.T {
			case "ping":
				send(outMsg{T: "pong", Version: version})
			case "scan":
				if scanner != nil {
					send(outMsg{T: "scanning"})
					continue
				}
				s := newScanner()
				emit := func(b []byte) {
					send(outMsg{T: "adv", Data: base64.RawURLEncoding.EncodeToString(b)})
				}
				fail := func(e *BLEError) {
					send(outMsg{T: "error", Code: e.Code, Detail: e.Detail})
				}
				if err := s.Start(emit, fail); err != nil {
					var be *BLEError
					if !errors.As(err, &be) {
						be = &BLEError{Code: "ble_error", Detail: err.Error()}
					}
					send(outMsg{T: "error", Code: be.Code, Detail: be.Detail})
					continue
				}
				scanner = s
				send(outMsg{T: "scanning"})
			case "stop":
				stopScan()
			default:
				err := fmt.Errorf("unknown command %q", r.msg.T)
				send(outMsg{T: "error", Code: "bad_request", Detail: err.Error()})
				return err
			}
		}
	}
}
