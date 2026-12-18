package main

import (
	"errors"
	"sort"
	"strings"
	"sync"

	"github.com/godbus/dbus/v5"
)

const (
	bluezName        = "org.bluez"
	ifaceAdapter     = "org.bluez.Adapter1"
	ifaceDevice      = "org.bluez.Device1"
	ifaceProps       = "org.freedesktop.DBus.Properties"
	ifaceObjManager  = "org.freedesktop.DBus.ObjectManager"
	errServiceUnknow = "org.freedesktop.DBus.Error.ServiceUnknown"
	errNameHasNoOwn  = "org.freedesktop.DBus.Error.NameHasNoOwner"
)

type managedObjects map[dbus.ObjectPath]map[string]map[string]dbus.Variant

type blueZScanner struct {
	connect func() (*dbus.Conn, error)

	mu      sync.Mutex
	conn    *dbus.Conn
	adapter dbus.ObjectPath
	sigs    chan *dbus.Signal
	matches [][]dbus.MatchOption
	done    chan struct{}
	stopped bool
}

func newBlueZScanner() *blueZScanner {
	return &blueZScanner{connect: func() (*dbus.Conn, error) { return dbus.ConnectSystemBus() }}
}

func (s *blueZScanner) Start(emit func([]byte), fail func(*BLEError)) error {
	conn, err := s.connect()
	if err != nil {
		return &BLEError{Code: "no_adapter", Detail: "cannot reach the system D-Bus: " + err.Error()}
	}

	var objs managedObjects
	err = conn.Object(bluezName, "/").Call(ifaceObjManager+".GetManagedObjects", 0).Store(&objs)
	if err != nil {
		conn.Close()
		var de dbus.Error
		if errors.As(err, &de) && (de.Name == errServiceUnknow || de.Name == errNameHasNoOwn) {
			return &BLEError{Code: "no_adapter", Detail: "bluetoothd is not running"}
		}
		return &BLEError{Code: "no_adapter", Detail: err.Error()}
	}

	adapter, powered := pickAdapter(objs)
	if adapter == "" {
		conn.Close()
		return &BLEError{Code: "no_adapter", Detail: "no Bluetooth adapter"}
	}
	if !powered {
		conn.Close()
		return &BLEError{Code: "powered_off", Detail: string(adapter)}
	}

	matches := [][]dbus.MatchOption{
		{
			dbus.WithMatchSender(bluezName),
			dbus.WithMatchInterface(ifaceProps),
			dbus.WithMatchMember("PropertiesChanged"),
			dbus.WithMatchPathNamespace(adapter),
		},
		{
			dbus.WithMatchSender(bluezName),
			dbus.WithMatchInterface(ifaceObjManager),
			dbus.WithMatchMember("InterfacesAdded"),
			dbus.WithMatchObjectPath("/"),
		},
	}
	for i, m := range matches {
		if err := conn.AddMatchSignal(m...); err != nil {
			for _, prev := range matches[:i] {
				_ = conn.RemoveMatchSignal(prev...)
			}
			conn.Close()
			return &BLEError{Code: "ble_error", Detail: "failed to subscribe to D-Bus signals: " + err.Error()}
		}
	}
	sigs := make(chan *dbus.Signal, 64)
	conn.Signal(sigs)

	s.mu.Lock()
	s.conn, s.adapter, s.sigs, s.matches = conn, adapter, sigs, matches
	s.done = make(chan struct{})
	s.mu.Unlock()

	ad := conn.Object(bluezName, adapter)
	filter := map[string]dbus.Variant{
		"Transport":     dbus.MakeVariant("le"),
		"DuplicateData": dbus.MakeVariant(true),
	}
	if call := ad.Call(ifaceAdapter+".SetDiscoveryFilter", 0, filter); call.Err != nil {
		s.Stop()
		return &BLEError{Code: "ble_error", Detail: "SetDiscoveryFilter: " + call.Err.Error()}
	}
	if call := ad.Call(ifaceAdapter+".StartDiscovery", 0); call.Err != nil {
		var de dbus.Error
		if errors.As(call.Err, &de) && de.Name == "org.bluez.Error.InProgress" {
		} else {
			s.Stop()
			if errors.As(call.Err, &de) && de.Name == "org.bluez.Error.NotReady" {
				return &BLEError{Code: "powered_off", Detail: string(adapter)}
			}
			return &BLEError{Code: "ble_error", Detail: "StartDiscovery: " + call.Err.Error()}
		}
	}

	go s.loop(sigs, adapter, s.done, emit, fail)
	return nil
}

func pickAdapter(objs managedObjects) (path dbus.ObjectPath, powered bool) {
	paths := make([]string, 0, len(objs))
	for p := range objs {
		paths = append(paths, string(p))
	}
	sort.Strings(paths)
	for _, p := range paths {
		props, ok := objs[dbus.ObjectPath(p)][ifaceAdapter]
		if !ok {
			continue
		}
		on, _ := props["Powered"].Value().(bool)
		if on {
			return dbus.ObjectPath(p), true
		}
		if path == "" {
			path = dbus.ObjectPath(p)
		}
	}
	return path, false
}

func (s *blueZScanner) loop(sigs chan *dbus.Signal, adapter dbus.ObjectPath, done chan struct{}, emit func([]byte), fail func(*BLEError)) {
	prefix := string(adapter) + "/"
	for {
		select {
		case <-done:
			return
		case sig, ok := <-sigs:
			if !ok {
				return
			}
			switch sig.Name {
			case ifaceProps + ".PropertiesChanged":
				if len(sig.Body) < 2 {
					continue
				}
				iface, _ := sig.Body[0].(string)
				changed, _ := sig.Body[1].(map[string]dbus.Variant)
				switch {
				case iface == ifaceDevice && strings.HasPrefix(string(sig.Path), prefix):
					if v, ok := changed["ServiceData"]; ok {
						for _, b := range fidoServiceData(v) {
							emit(b)
						}
					}
				case iface == ifaceAdapter && sig.Path == adapter:
					if v, ok := changed["Powered"]; ok {
						if on, _ := v.Value().(bool); !on {
							fail(&BLEError{Code: "powered_off", Detail: string(adapter)})
						}
					}
				}
			case ifaceObjManager + ".InterfacesAdded":
				if len(sig.Body) < 2 {
					continue
				}
				path, _ := sig.Body[0].(dbus.ObjectPath)
				ifaces, _ := sig.Body[1].(map[string]map[string]dbus.Variant)
				if !strings.HasPrefix(string(path), prefix) {
					continue
				}
				if v, ok := ifaces[ifaceDevice]["ServiceData"]; ok {
					for _, b := range fidoServiceData(v) {
						emit(b)
					}
				}
			case "org.freedesktop.DBus.Local.Disconnected":
				fail(&BLEError{Code: "ble_error", Detail: "lost D-Bus connection"})
				return
			}
		}
	}
}

func (s *blueZScanner) Stop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped || s.conn == nil {
		return
	}
	s.stopped = true
	close(s.done)
	_ = s.conn.Object(bluezName, s.adapter).Call(ifaceAdapter+".StopDiscovery", 0).Err
	for _, m := range s.matches {
		_ = s.conn.RemoveMatchSignal(m...)
	}
	s.conn.RemoveSignal(s.sigs)
	_ = s.conn.Close()
}
