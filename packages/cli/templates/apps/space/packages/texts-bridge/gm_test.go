package main

import (
	"encoding/json"
	"testing"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

func text(s string) *gmproto.MessageInfo {
	return &gmproto.MessageInfo{Data: &gmproto.MessageInfo_MessageContent{MessageContent: &gmproto.MessageContent{Content: s}}}
}

func media() *gmproto.MessageInfo {
	return &gmproto.MessageInfo{Data: &gmproto.MessageInfo_MediaContent{MediaContent: &gmproto.MediaContent{MediaID: "m"}}}
}

func message(status gmproto.MessageStatusType, parts ...*gmproto.MessageInfo) *gmproto.Message {
	return &gmproto.Message{
		Timestamp:     time.Date(2026, 11, 24, 9, 30, 0, 0, time.UTC).UnixMicro(),
		MessageStatus: &gmproto.MessageStatus{Status: status},
		MessageInfo:   parts,
	}
}

func TestDescribeMessage(t *testing.T) {
	cases := []struct {
		name     string
		m        *gmproto.Message
		withText bool
		out      bool
		kind     string
		readable string
		length   int
		text     string
	}{
		{"incoming text", message(gmproto.MessageStatusType_INCOMING_COMPLETE, text("hello")), false, false, "text", "yes", 5, ""},
		{"words only when asked", message(gmproto.MessageStatusType_INCOMING_COMPLETE, text("hello")), true, false, "text", "yes", 5, "hello"},
		{"length counts characters not bytes", message(gmproto.MessageStatusType_OUTGOING_DELIVERED, text("héllo 👋")), false, true, "text", "yes", 7, ""},
		{"media only", message(gmproto.MessageStatusType_INCOMING_COMPLETE, media()), false, false, "media", "n/a", 0, ""},
		{"text and media", message(gmproto.MessageStatusType_OUTGOING_COMPLETE, text("look"), media()), false, true, "text+media", "yes", 4, ""},
		{"nothing readable", message(gmproto.MessageStatusType_INCOMING_FAILED_TO_DECRYPT), false, false, "empty", "no", 0, ""},
		{"a group-created notice is a system line", message(gmproto.MessageStatusType_TOMBSTONE_RCS_GROUP_CREATED), false, false, "system", "n/a", 0, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := describeMessage(c.m, c.withText)
			if got.Kind != c.kind || got.Readable != c.readable || got.Len != c.length || got.Out != c.out || got.Text != c.text {
				t.Fatalf("%+v", got)
			}
			if got.At.UTC().Hour() != 9 {
				t.Fatalf("time %v", got.At)
			}
		})
	}
}

func TestDirectionFallsBackToTheSendersFlagWhenThereIsNoStatus(t *testing.T) {
	m := &gmproto.Message{SenderParticipant: &gmproto.Participant{IsMe: true}}
	if !messageFromMe(m, 0) {
		t.Fatal("the sender flag should mark it as mine")
	}
	if !messageFromMe(&gmproto.Message{ParticipantID: "1"}, 0) {
		t.Fatal("participant 1 is the owner of the phone")
	}
	if messageFromMe(&gmproto.Message{}, 0) {
		t.Fatal("no information is not mine")
	}
}

func TestConvInfoKindsAndGroups(t *testing.T) {
	rcs := convInfo(&gmproto.Conversation{ConversationID: "a", Type: gmproto.ConversationType_RCS, OtherParticipants: []string{"x", "y"}})
	if rcs.Kind != "rcs" || !rcs.Group {
		t.Fatalf("%+v", rcs)
	}
	sms := convInfo(&gmproto.Conversation{ConversationID: "b", Type: gmproto.ConversationType_SMS, OtherParticipants: []string{"x"}})
	if sms.Kind != "sms" || sms.Group {
		t.Fatalf("%+v", sms)
	}
	if convInfo(&gmproto.Conversation{}).Kind != "unknown" {
		t.Fatal("no type is unknown")
	}
	if !convInfo(&gmproto.Conversation{IsGroupChat: true}).Group {
		t.Fatal("the flag marks a group")
	}
}

// The stored session is the library's own AuthData as JSON. A made one must survive the
// round trip the probe does (store, read, connect), keys and cookies included.
func TestAuthDataSurvivesTheStoreAndReadBack(t *testing.T) {
	ad := libgm.NewAuthData()
	ad.Cookies = map[string]string{"SID": fakeSID}
	ad.TachyonAuthToken = []byte("a token")
	ad.TachyonExpiry = time.Date(2026, 11, 25, 10, 0, 0, 0, time.UTC)
	raw, err := json.Marshal(ad)
	if err != nil {
		t.Fatal(err)
	}
	back := &libgm.AuthData{}
	if err := json.Unmarshal(raw, back); err != nil {
		t.Fatal(err)
	}
	again, _ := json.Marshal(back)
	if string(raw) != string(again) {
		t.Fatal("the session changed in a round trip, so every probe would look like a refresh")
	}
	if back.Cookies["SID"] != fakeSID || string(back.TachyonAuthToken) != "a token" || back.RequestCrypto == nil || back.RefreshKey == nil {
		t.Fatalf("%+v", back)
	}
	facts := sessionFacts(raw)
	if len(facts.Cookies) != 1 || facts.Expiry.IsZero() {
		t.Fatalf("%+v", facts)
	}
}
