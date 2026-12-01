package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"
)

var recordNow = time.Date(2026, 11, 25, 12, 0, 0, 0, time.UTC)

func recParticipant(id string, t gmproto.IdentifierType, number, name string, me bool) *gmproto.Participant {
	return &gmproto.Participant{ID: &gmproto.SmallInfo{Type: t, Number: number, ParticipantID: id}, FullName: name, FirstName: strings.Fields(name + " x")[0], IsMe: me}
}

func recConversation(id, name string, typ gmproto.ConversationType, unread bool, group bool, others ...*gmproto.Participant) *gmproto.Conversation {
	c := &gmproto.Conversation{
		ConversationID: id, Name: name, Type: typ, Unread: unread, IsGroupChat: group,
		LastMessageTimestamp: recordNow.Add(-time.Hour).UnixMicro(),
		Participants:         append([]*gmproto.Participant{recParticipant("1", gmproto.IdentifierType_PHONE, "+15555550000", "", true)}, others...),
		LatestMessage:        &gmproto.LatestMessage{DisplayContent: "latest words of " + name, DisplayName: name},
	}
	for _, o := range others {
		c.OtherParticipants = append(c.OtherParticipants, o.GetID().GetParticipantID())
	}
	return c
}

func recMsgs(conv string, base time.Time, words string, parts ...*gmproto.MessageInfo) []*gmproto.Message {
	mk := func(i int, out bool) *gmproto.Message {
		st := gmproto.MessageStatusType_INCOMING_COMPLETE
		if out {
			st = gmproto.MessageStatusType_OUTGOING_DELIVERED
		}
		m := plantedMessage(conv+"-m"+string(rune('a'+i)), base.Add(-time.Duration(i)*time.Minute).UnixMicro(), words+" number "+string(rune('a'+i)), st)
		m.ConversationID = conv
		if i == 0 {
			m.MessageInfo = append(m.MessageInfo, parts...)
		}
		return m
	}
	return []*gmproto.Message{mk(0, false), mk(1, true), mk(2, false), mk(3, true)}
}

func rawMsgs(ms []*gmproto.Message) History {
	var h History
	for _, m := range ms {
		h.Msgs = append(h.Msgs, RawMsg{Info: describeMessage(m, false), Media: mediaTypes(m), Proto: m})
	}
	h.Pages, h.Descending = 1, 1
	return h
}

func audio() *gmproto.MessageInfo {
	return &gmproto.MessageInfo{Data: &gmproto.MessageInfo_MediaContent{MediaContent: &gmproto.MediaContent{
		Format: gmproto.MediaFormats_AUDIO_AAC, MediaID: "audio-9f8e7d6c5b", MediaName: "voice-20261124.m4a", Size: 4096, MimeType: "audio/mp4", DecryptionKey: []byte("voice-key-0123456789abcdef012345"),
	}}}
}

func recordFixture() (*fakeGateway, *memStore, *fakeSession) {
	g, store, sess := probeFixture()
	person := recParticipant("2", gmproto.IdentifierType_PHONE, "+15555551234", "Rosa Delgado", false)
	other := recParticipant("2", gmproto.IdentifierType_PHONE, "+15555559876", "Dorian Pike", false)
	convs := []*gmproto.Conversation{
		recConversation("conv-7731904", "Rosa Delgado", gmproto.ConversationType_RCS, true, false, person),
		recConversation("conv-8841000", "Dorian Pike", gmproto.ConversationType_SMS, false, false, other),
		recConversation("conv-1100001", "Garden Club", gmproto.ConversationType_RCS, false, true, person, other),
		recConversation("conv-1100002", "Soccer Parents", gmproto.ConversationType_SMS, false, true, person, other),
		recConversation("conv-2200001", "246810", gmproto.ConversationType_SMS, false, false, recParticipant("2", gmproto.IdentifierType_PHONE_SHORT_NO_COUNTRY, "246810", "246810", false)),
		recConversation("conv-2200002", "PARCEL", gmproto.ConversationType_SMS, false, false, recParticipant("2", gmproto.IdentifierType_ALPHA_SHORT_NO_COUNTRY, "PARCEL", "PARCEL", false)),
		recConversation("conv-2200003", "Northfield", gmproto.ConversationType_RCS, false, false, recParticipant("2", gmproto.IdentifierType_BOT, "northfield-bank@rbm.example", "Northfield", false)),
		recConversation("conv-3300001", "Old Friend", gmproto.ConversationType_RCS, false, false, person),
	}
	convs[7].LastMessageTimestamp = recordNow.Add(-90 * 24 * time.Hour).UnixMicro() // nothing in the last 30 days
	sess.convs = ConvList{Pages: 1}
	sess.history = map[string]History{}
	for i, c := range convs {
		info := convInfo(c)
		sess.convs.Items = append(sess.convs.Items, info)
		sess.convs.Raw = append(sess.convs.Raw, c)
		var parts []*gmproto.MessageInfo
		if c.GetConversationID() == "conv-8841000" {
			parts = []*gmproto.MessageInfo{plantedImage(), audio()}
		}
		sess.history[c.GetConversationID()] = rawMsgs(recMsgs(c.GetConversationID(), recordNow.Add(-time.Duration(i+1)*time.Hour), "private words about "+c.GetName(), parts...))
	}
	sess.live = []LiveEvent{
		{Kind: "conversation", Proto: proto.Clone(convs[0])},
		{Kind: "message", IsOld: true, Proto: sess.history["conv-7731904"].Msgs[0].Proto},
	}
	return g, store, sess
}

func runRecordProbe(t *testing.T, dir string) (int, testOut, *memStore) {
	t.Helper()
	out := newTestOut()
	g, store, _ := recordFixture()
	code := runProbe(context.Background(), probeDeps{Out: out.Out, Gateway: g, Store: store, RecordDir: dir, ShiftWeeks: 30, Now: func() time.Time { return recordNow }})
	return code, out, store
}

func TestRecordCountsByKindWithNoWordsAndWritesFixtures(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "recorded")
	code, out, store := runRecordProbe(t, dir)
	text := out.all()
	t.Log("\n" + text)
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, text)
	}
	for _, want := range []string{
		"Conversations by kind (all 8 the phone lists)",
		"Conversations with a message in the last 30 days",
		"Messages in the last 30 days, in/out",
		"BOT 1", "ALPHA_SHORT_NO_COUNTRY 1", "PHONE_SHORT_NO_COUNTRY 1",
		"Conversations the phone marks unread, by kind: person 1",
		"image 1", "audio 1",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %q in:\n%s", want, text)
		}
	}
	// the table rows, by kind: one of each business kind, two groups, two people, three days of nothing in the old one
	for _, row := range []string{"person", "group", "short code", "named sender", "business chat"} {
		if !strings.Contains(text, row) {
			t.Errorf("no row for %s", row)
		}
	}
	for i, p := range planted {
		if strings.Contains(text, p) || strings.Contains(text, "private words") {
			t.Fatalf("a real value was printed (planted %d)", i)
		}
	}
	for _, name := range []string{"Rosa", "Dorian", "Garden Club", "Soccer Parents", "latest words"} {
		if strings.Contains(text, name) {
			t.Errorf("a name or a word was printed: %q", name)
		}
	}
	_ = store

	// the files: decode with the library's types, none of it real, all of it the generator's
	var man manifest
	raw, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil || json.Unmarshal(raw, &man) != nil {
		t.Fatalf("manifest: %v", err)
	}
	if man.TimeShiftWeeks != 30 || len(man.Cases) < 8 || len(man.Live) != 2 {
		t.Fatalf("%+v", man)
	}
	have := map[string]bool{}
	for _, c := range man.Cases {
		have[c.Name] = true
	}
	for _, want := range []string{"rcs-one-to-one", "sms-one-to-one", "rcs-group", "mms-group", "short-code", "named-sender", "business-chat", "picture", "voice-note", "unread"} {
		if !have[want] {
			t.Errorf("no case %s: %v", want, have)
		}
	}
	checkRecordedFolder(t, dir)
	if _, err := os.Stat(filepath.Join(dir, "README.md")); err != nil {
		t.Error("no README")
	}
}

func TestAKindTheLastThirtyDaysDidNotHoldIsReadOlderForTheFixturesOnly(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "recorded")
	out := newTestOut()
	g, store, sess := recordFixture()
	// the short code's texts are two months old: out of the counts, still wanted as a fixture
	id := "conv-2200001"
	h := sess.history[id]
	for i := range h.Msgs {
		h.Msgs[i].Info.At = recordNow.Add(-60 * 24 * time.Hour)
	}
	sess.history[id] = h
	for i := range sess.convs.Items {
		if sess.convs.Items[i].ID == id {
			sess.convs.Items[i].Last = recordNow.Add(-60 * 24 * time.Hour)
		}
	}
	code := runProbe(context.Background(), probeDeps{Out: out.Out, Gateway: g, Store: store, RecordDir: dir, ShiftWeeks: 30, Now: func() time.Time { return recordNow }})
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, out.all())
	}
	text := out.all()
	section := text[strings.Index(text, "Conversations with a message in the last 30 days"):]
	line := section[strings.Index(section, "short code"):]
	if f := strings.Fields(line[:strings.Index(line, "\n")]); f[len(f)-1] != "0" {
		t.Errorf("the old short code was counted in the last 30 days: %v", f)
	}
	var man manifest
	raw, _ := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err := json.Unmarshal(raw, &man); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, c := range man.Cases {
		found = found || c.Name == "short-code"
	}
	if !found || !strings.Contains(text, "read one older page of 1 more") {
		t.Errorf("the short code should still be a fixture (%v):\n%s", man.NotFound, text)
	}
}

func TestRecordedFilesHoldNoPlantedValue(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "recorded")
	if code, out, _ := runRecordProbe(t, dir); code != 0 {
		t.Fatalf("exit %d\n%s", code, out.all())
	}
	var read int
	err := filepath.Walk(dir, func(path string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		data, _ := os.ReadFile(path)
		read++
		for i, p := range append(planted, "Dorian", "Pike", "private words", "latest words", "+15555559876", "voice-key", "northfield-bank", "Soccer", "audio-9f8e") {
			if strings.Contains(string(data), p) {
				t.Errorf("%s holds real value %d", filepath.Base(path), i)
			}
		}
		return nil
	})
	if err != nil || read < 20 {
		t.Fatalf("%v, %d files", err, read)
	}
}

func TestRecordRefusesAFolderThatIsNotAnEarlierRecording(t *testing.T) {
	dir := t.TempDir()
	keep := filepath.Join(dir, "notes.txt")
	if err := os.WriteFile(keep, []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, out, _ := runRecordProbe(t, dir)
	if code == 0 || !strings.Contains(out.all(), "not touching it") {
		t.Fatalf("exit %d\n%s", code, out.all())
	}
	if b, err := os.ReadFile(keep); err != nil || string(b) != "mine" {
		t.Fatal("a file of the owner's was touched")
	}
}

func TestRecordingAgainReplacesTheEarlierRecording(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "recorded")
	runRecordProbe(t, dir)
	stale := filepath.Join(dir, "cases", "stale.pb")
	_ = os.WriteFile(stale, []byte("x"), 0o600)
	if code, out, _ := runRecordProbe(t, dir); code != 0 {
		t.Fatalf("exit %d\n%s", code, out.all())
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatal("an old file was left in the recording")
	}
}

func TestTheByteGateSeesARealValueInsideSerializedBytes(t *testing.T) {
	_, _, sess := recordFixture()
	real := harvestAll(sess.convs.Raw...)
	if len(real.long) == 0 {
		t.Fatal("nothing harvested")
	}
	if !real.leaksInBytes([]byte("xx" + real.long[0] + "yy")) {
		t.Fatal("the byte check must see a real value inside bytes")
	}
	if real.leaksInBytes([]byte("nothing of the owner's here")) {
		t.Fatal("the byte check cries wolf")
	}
}

func TestAnInventedValueNeverEqualsARealOne(t *testing.T) {
	// the real set holds the first invented name the generator would make; it must skip it
	real := newRealSet()
	real.addString(fakeFirstAt(0), false)
	f := newFaker(real, 1)
	if got := f.person("Somebody"); got == fakeFirstAt(0) {
		t.Fatalf("an invented name equals a real one: %q", got)
	}
}

// checkRecordedFolder decodes every .pb under dir with the library's own types and checks
// that nothing in it is a value the generator did not make.
func checkRecordedFolder(t *testing.T, dir string) {
	t.Helper()
	var man manifest
	raw, _ := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err := json.Unmarshal(raw, &man); err != nil {
		t.Fatal(err)
	}
	type item struct{ path, typ string }
	var items []item
	for _, c := range man.Cases {
		items = append(items, item{c.Conversation, c.Type})
		for _, m := range c.Messages {
			items = append(items, item{m.Path, m.Type})
		}
	}
	for _, l := range man.Live {
		items = append(items, item{l.Path, l.Type})
	}
	for _, it := range items {
		mt, err := protoregistry.GlobalTypes.FindMessageByName(protoreflect.FullName(it.typ))
		if err != nil {
			t.Errorf("%s: the library has no type %s", it.path, it.typ)
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(it.path)))
		if err != nil {
			t.Errorf("%s: %v", it.path, err)
			continue
		}
		m := mt.New().Interface()
		if err := proto.Unmarshal(data, m); err != nil {
			t.Errorf("%s does not decode as %s: %v", it.path, it.typ, err)
			continue
		}
		if problems := fakeProblems(m.ProtoReflect(), it.path); len(problems) > 0 {
			t.Errorf("%s holds values the generator did not make: %v", it.path, problems)
		}
	}
}
