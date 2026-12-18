package main

import (
	"bufio"
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/godbus/dbus/v5"
)

const busConfig = `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:path=%SOCK%</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>`

func privateBus(t *testing.T) string {
	t.Helper()
	daemon, err := exec.LookPath("dbus-daemon")
	if err != nil {
		t.Skip("dbus-daemon not available")
	}
	dir := t.TempDir()
	sock := filepath.Join(dir, "bus")
	conf := filepath.Join(dir, "bus.conf")
	if err := os.WriteFile(conf, []byte(strings.ReplaceAll(busConfig, "%SOCK%", sock)), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(daemon, "--nofork", "--print-address=1", "--config-file="+conf)
	stdout, _ := cmd.StdoutPipe()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cmd.Process.Kill(); cmd.Wait() })
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil {
		t.Fatalf("dbus-daemon: %v", err)
	}
	return strings.TrimSpace(line)
}

type fakeAdapter struct {
	mu      sync.Mutex
	calls   []string
	filter  map[string]dbus.Variant
	startEr *dbus.Error
}

func (a *fakeAdapter) record(c string) { a.mu.Lock(); a.calls = append(a.calls, c); a.mu.Unlock() }

func (a *fakeAdapter) SetDiscoveryFilter(f map[string]dbus.Variant) *dbus.Error {
	a.mu.Lock()
	a.filter = f
	a.mu.Unlock()
	a.record("SetDiscoveryFilter")
	return nil
}
func (a *fakeAdapter) StartDiscovery() *dbus.Error {
	a.record("StartDiscovery")
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.startEr
}
func (a *fakeAdapter) StopDiscovery() *dbus.Error { a.record("StopDiscovery"); return nil }

func (a *fakeAdapter) callList() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return strings.Join(a.calls, ",")
}

type fakeObjManager struct{ objs managedObjects }

func (o *fakeObjManager) GetManagedObjects() (managedObjects, *dbus.Error) { return o.objs, nil }

func fakeBlueZ(t *testing.T, addr string, powered bool) (*dbus.Conn, *fakeAdapter) {
	t.Helper()
	conn, err := dbus.Connect(addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	ad := &fakeAdapter{}
	om := &fakeObjManager{objs: managedObjects{
		"/org/bluez/hci0": {ifaceAdapter: {"Powered": dbus.MakeVariant(powered)}},
	}}
	if err := conn.Export(om, "/", ifaceObjManager); err != nil {
		t.Fatal(err)
	}
	if err := conn.Export(ad, "/org/bluez/hci0", ifaceAdapter); err != nil {
		t.Fatal(err)
	}
	if r, err := conn.RequestName(bluezName, dbus.NameFlagDoNotQueue); err != nil || r != dbus.RequestNameReplyPrimaryOwner {
		t.Fatalf("RequestName: %v %v", r, err)
	}
	return conn, ad
}

func scannerOn(addr string) *blueZScanner {
	return &blueZScanner{connect: func() (*dbus.Conn, error) { return dbus.Connect(addr) }}
}

func serviceData(uuid string, b []byte) map[string]dbus.Variant {
	return map[string]dbus.Variant{
		"ServiceData": dbus.MakeVariant(map[string]dbus.Variant{uuid: dbus.MakeVariant(b)}),
	}
}

func TestBlueZScan(t *testing.T) {
	addr := privateBus(t)
	bz, ad := fakeBlueZ(t, addr, true)

	got := make(chan []byte, 10)
	fails := make(chan *BLEError, 10)
	sc := scannerOn(addr)
	if err := sc.Start(func(b []byte) { got <- b }, func(e *BLEError) { fails <- e }); err != nil {
		t.Fatal(err)
	}
	if c := ad.callList(); c != "SetDiscoveryFilter,StartDiscovery" {
		t.Fatalf("calls: %s", c)
	}
	ad.mu.Lock()
	filter := ad.filter
	ad.mu.Unlock()
	if tr, _ := filter["Transport"].Value().(string); tr != "le" {
		t.Fatalf("filter: %v", filter)
	}

	fido := bytes.Repeat([]byte{0x11}, 20)
	fido2 := bytes.Repeat([]byte{0x22}, 20)
	dev := dbus.ObjectPath("/org/bluez/hci0/dev_AA_BB_CC_DD_EE_FF")
	emit := func(path dbus.ObjectPath, iface string, props map[string]dbus.Variant) {
		t.Helper()
		if err := bz.Emit(path, ifaceProps+".PropertiesChanged", iface, props, []string{}); err != nil {
			t.Fatal(err)
		}
	}

	emit(dev, ifaceDevice, serviceData("0000feaa-0000-1000-8000-00805f9b34fb", fido))
	emit(dev, ifaceDevice, serviceData("0000fff9-0000-1000-8000-00805f9b34fb", fido[:10]))
	emit(dev, "org.bluez.MediaPlayer1", serviceData("0000fff9-0000-1000-8000-00805f9b34fb", fido))
	emit("/org/bluez/hci1/dev_X", ifaceDevice, serviceData("0000fff9-0000-1000-8000-00805f9b34fb", fido))
	emit(dev, ifaceDevice, serviceData("0000fff9-0000-1000-8000-00805f9b34fb", fido))
	err := bz.Emit("/", ifaceObjManager+".InterfacesAdded", dbus.ObjectPath("/org/bluez/hci0/dev_11_22_33_44_55_66"),
		map[string]map[string]dbus.Variant{ifaceDevice: serviceData("0000fde2-0000-1000-8000-00805f9b34fb", fido2)})
	if err != nil {
		t.Fatal(err)
	}

	for _, want := range [][]byte{fido, fido2} {
		select {
		case b := <-got:
			if !bytes.Equal(b, want) {
				t.Fatalf("advert %x, want %x", b, want)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("advert not received")
		}
	}
	select {
	case b := <-got:
		t.Fatalf("unexpected advert %x", b)
	case <-time.After(200 * time.Millisecond):
	}

	emit("/org/bluez/hci0", ifaceAdapter, map[string]dbus.Variant{"Powered": dbus.MakeVariant(false)})
	select {
	case e := <-fails:
		if e.Code != "powered_off" {
			t.Fatalf("error %+v", e)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("power-off not reported")
	}

	sc.Stop()
	sc.Stop()
	if c := ad.callList(); !strings.HasSuffix(c, "StopDiscovery") || strings.Count(c, "StopDiscovery") != 1 {
		t.Fatalf("calls: %s", c)
	}
}

func TestBlueZPoweredOff(t *testing.T) {
	addr := privateBus(t)
	_, ad := fakeBlueZ(t, addr, false)
	err := scannerOn(addr).Start(func([]byte) {}, func(*BLEError) {})
	if be, ok := err.(*BLEError); !ok || be.Code != "powered_off" {
		t.Fatalf("got %v", err)
	}
	if c := ad.callList(); c != "" {
		t.Fatalf("should not have called the adapter: %s", c)
	}
}

func TestBlueZNotReady(t *testing.T) {
	addr := privateBus(t)
	_, ad := fakeBlueZ(t, addr, true)
	ad.mu.Lock()
	ad.startEr = &dbus.Error{Name: "org.bluez.Error.NotReady", Body: []any{"Resource Not Ready"}}
	ad.mu.Unlock()
	err := scannerOn(addr).Start(func([]byte) {}, func(*BLEError) {})
	if be, ok := err.(*BLEError); !ok || be.Code != "powered_off" {
		t.Fatalf("got %v", err)
	}
}

func TestBlueZMissing(t *testing.T) {
	addr := privateBus(t)
	err := scannerOn(addr).Start(func([]byte) {}, func(*BLEError) {})
	if be, ok := err.(*BLEError); !ok || be.Code != "no_adapter" {
		t.Fatalf("got %v", err)
	}
}

func TestBlueZNoAdapter(t *testing.T) {
	addr := privateBus(t)
	conn, err := dbus.Connect(addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.Export(&fakeObjManager{objs: managedObjects{"/org/bluez": {"org.bluez.AgentManager1": {}}}}, "/", ifaceObjManager)
	conn.RequestName(bluezName, dbus.NameFlagDoNotQueue)
	err = scannerOn(addr).Start(func([]byte) {}, func(*BLEError) {})
	if be, ok := err.(*BLEError); !ok || be.Code != "no_adapter" {
		t.Fatalf("got %v", err)
	}
}
