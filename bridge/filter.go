package main

import (
	"sort"
	"strings"

	"github.com/godbus/dbus/v5"
)

var fidoUUIDs = map[string]bool{
	"0000fff9-0000-1000-8000-00805f9b34fb": true,
	"0000fde2-0000-1000-8000-00805f9b34fb": true,
}

const advertLen = 20

func fidoServiceData(v dbus.Variant) [][]byte {
	sd, ok := v.Value().(map[string]dbus.Variant)
	if !ok {
		return nil
	}
	keys := make([]string, 0, len(sd))
	for k := range sd {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var out [][]byte
	for _, k := range keys {
		if !fidoUUIDs[strings.ToLower(k)] {
			continue
		}
		b, ok := sd[k].Value().([]byte)
		if !ok || len(b) != advertLen {
			continue
		}
		out = append(out, append([]byte(nil), b...))
	}
	return out
}
