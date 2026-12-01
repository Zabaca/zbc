package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"google.golang.org/protobuf/proto"
)

// These tests read testdata/recorded, what `probe --record` wrote from the real phone: the
// library's own objects with every private value replaced. They are the bridge's test input.

const recordedDir = "testdata/recorded"

func recordedManifest(t *testing.T) manifest {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(recordedDir, "manifest.json"))
	if os.IsNotExist(err) {
		t.Skip("nothing recorded yet: run `go run . probe --record testdata/recorded` from the main checkout")
	}
	if err != nil {
		t.Fatal(err)
	}
	var m manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestEveryRecordedFileDecodesWithTheLibrarysTypesAndIsMadeByTheGenerator(t *testing.T) {
	recordedManifest(t)
	checkRecordedFolder(t, recordedDir)
}

func TestEveryFileInTheRecordingIsInTheManifest(t *testing.T) {
	m := recordedManifest(t)
	listed := map[string]bool{"manifest.json": true, "README.md": true}
	for _, c := range m.Cases {
		listed[c.Conversation] = true
		for _, msg := range c.Messages {
			listed[msg.Path] = true
		}
	}
	for _, l := range m.Live {
		listed[l.Path] = true
	}
	err := filepath.Walk(recordedDir, func(path string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		rel, _ := filepath.Rel(recordedDir, path)
		if !listed[filepath.ToSlash(rel)] {
			t.Errorf("%s is not in the manifest", rel)
		}
		delete(listed, filepath.ToSlash(rel))
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for missing := range listed {
		t.Errorf("the manifest lists %s, which is not there", missing)
	}
}

func TestTheClassifierAgreesWithTheRecordedKindOfEachConversation(t *testing.T) {
	m := recordedManifest(t)
	for _, c := range m.Cases {
		data, err := os.ReadFile(filepath.Join(recordedDir, filepath.FromSlash(c.Conversation)))
		if err != nil {
			t.Fatal(err)
		}
		conv := &gmproto.Conversation{}
		if err := proto.Unmarshal(data, conv); err != nil {
			t.Fatal(err)
		}
		info := convInfo(conv)
		if info.Who != c.Who || info.Kind != c.Transport || info.Group != c.Group || info.Unread != c.Unread {
			t.Errorf("%s: the recorded object classifies as %s/%s/group=%v/unread=%v, the manifest says %s/%s/%v/%v", c.Name, info.Who, info.Kind, info.Group, info.Unread, c.Who, c.Transport, c.Group, c.Unread)
		}
	}
}

func TestTheRecordedMessagesAreDescribedAsTheManifestSays(t *testing.T) {
	m := recordedManifest(t)
	for _, c := range m.Cases {
		for _, msg := range c.Messages {
			data, err := os.ReadFile(filepath.Join(recordedDir, filepath.FromSlash(msg.Path)))
			if err != nil {
				t.Fatal(err)
			}
			got := &gmproto.Message{}
			if err := proto.Unmarshal(data, got); err != nil {
				t.Fatal(err)
			}
			info := describeMessage(got, false)
			if info.Out != msg.FromMe || info.Kind != msg.Kind || info.Readable != msg.Readable || info.Status != msg.Status || strings.Join(mediaTypes(got), ",") != strings.Join(msg.Media, ",") {
				t.Errorf("%s: described as %+v, the manifest says %+v", msg.Path, info, msg)
			}
		}
	}
}

func TestTheRecordingCoversTheCasesTheBridgeNeeds(t *testing.T) {
	m := recordedManifest(t)
	have := map[string]manifestCase{}
	for _, c := range m.Cases {
		have[c.Name] = c
	}
	// the cases that depend on what the phone held are named in the manifest when absent
	notFound := map[string]bool{}
	for _, n := range m.NotFound {
		notFound[n] = true
	}
	for _, spec := range caseSpecs {
		if _, ok := have[spec.Name]; !ok && !notFound[spec.Name] {
			t.Errorf("case %s is neither recorded nor listed as not found", spec.Name)
		}
	}
	sent := false
	for _, c := range m.Cases {
		for _, msg := range c.Messages {
			sent = sent || msg.FromMe
		}
	}
	if !sent {
		t.Error("no recorded message was sent by the owner")
	}
}
