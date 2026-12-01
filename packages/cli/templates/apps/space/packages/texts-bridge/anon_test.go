package main

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

// ---- what a value the generator made looks like (used here and on the recorded files) ----

const checkLimit = 5000 // counters tried when asking "did the generator make this?"

var (
	idSets      = map[string]map[string]bool{}
	firstNames  = map[string]bool{}
	lastNames   = map[string]bool{}
	fakeWordSet = map[string]bool{}
)

func init() {
	for n := 0; n < len(firstSyllA)*len(firstSyllB); n++ {
		firstNames[fakeFirstAt(n)] = true
	}
	for n := 0; n < len(lastSyllA)*len(lastSyllB); n++ {
		lastNames[fakeLastAt(n)] = true
	}
	for _, w := range fakeWordList {
		fakeWordSet[w] = true
	}
}

func isFakeID(s string) bool {
	if shortDigits(s) {
		return true
	}
	shape := shapeOf(s)
	set, ok := idSets[shape]
	if !ok {
		set = map[string]bool{}
		for n := 0; n < checkLimit; n++ {
			set[fakeIDAt(shape, n)] = true
		}
		idSets[shape] = set
	}
	return set[s]
}

func isFakePhone(s string) bool {
	if strings.Trim(s, "0123456789+()-.  ") != "" {
		return false
	}
	d := digitsOf(s)
	if len(d) == 11 && d[0] == '1' {
		d = d[1:]
	}
	if len(d) == 10 {
		area := false
		for _, a := range fakeAreaCodes {
			area = area || d[:3] == a
		}
		return area && d[3:8] == "55501"
	}
	return len(d) >= 7 && strings.HasPrefix(d, "99")
}

func isFakeWords(s string) bool {
	if s == "" {
		return true
	}
	for _, tok := range strings.Fields(s) {
		if !fakeWordSet[strings.ToLower(strings.Trim(tok, ".,;:!?"))] {
			return false
		}
	}
	return true
}

func isFakePerson(s string) bool {
	f := strings.Fields(s)
	switch len(f) {
	case 1:
		return firstNames[f[0]]
	case 2:
		return firstNames[f[0]] && lastNames[f[1]]
	}
	return false
}

func isFakeURL(s string) bool { return strings.HasPrefix(s, "https://fixture.invalid/u") }
func isFakeEmail(s string) bool {
	return strings.HasSuffix(s, "@fixture.invalid") && strings.HasPrefix(s, "person")
}

func isFakeFile(s string) bool {
	if dot := strings.LastIndex(s, "."); dot > 0 && len(s)-dot <= 6 {
		return isFakeID(s[:dot])
	}
	return isFakeID(s)
}

func isFakeBytes(b []byte) bool {
	for n := 0; n < checkLimit; n++ {
		if string(fakeBytesAt(n, len(b))) == string(b) {
			return true
		}
	}
	return false
}

// fakeProblems lists, by field name, every private value in m that the generator did not
// make, and every unknown field. Large numbers are not checked here: the run itself checks
// them against what was real.
func fakeProblems(m protoreflect.Message, path string) []string {
	var out []string
	md := m.Descriptor()
	if len(m.GetUnknown()) > 0 {
		out = append(out, path+" (unknown fields)")
	}
	for i := 0; i < md.Fields().Len(); i++ {
		fd := md.Fields().Get(i)
		if !m.Has(fd) {
			continue
		}
		at := path + "." + string(fd.Name())
		check := func(v protoreflect.Value) {
			if fd.Kind() == protoreflect.StringKind {
				if !fakeString(classOf(fd), v.String()) {
					out = append(out, at)
				}
			} else if fd.Kind() == protoreflect.BytesKind && len(v.Bytes()) > 0 && !isFakeBytes(v.Bytes()) {
				out = append(out, at)
			}
		}
		switch {
		case fd.IsMap():
			out = append(out, at+" (a map)")
		case fd.IsList():
			l := m.Get(fd).List()
			for j := 0; j < l.Len(); j++ {
				if fd.Message() != nil {
					out = append(out, fakeProblems(l.Get(j).Message(), at)...)
				} else {
					check(l.Get(j))
				}
			}
		case fd.Message() != nil:
			out = append(out, fakeProblems(m.Get(fd).Message(), at)...)
		default:
			check(m.Get(fd))
		}
	}
	return out
}

func fakeString(c class, s string) bool {
	if s == "" || shortDigits(s) {
		return true
	}
	switch c {
	case cKeep:
		return !strings.ContainsAny(s, " ") && strings.Contains(s, "/")
	case cText:
		return isFakeWords(s)
	case cID:
		return isFakeID(s)
	case cURL:
		return isFakeURL(s)
	case cFile:
		return isFakeFile(s)
	}
	return isFakeID(s) || isFakePhone(s) || isFakePerson(s) || isFakeWords(s) || isFakeURL(s) || isFakeEmail(s)
}

// ---- a made-up phone, with real-looking values planted so a leak can be seen ----

var planted = []string{
	"Rosa Delgado", "Rosa", "Delgado", "+15555551234", "(555) 555-1234", "555-555-1234", "5555551234",
	"see you at Elm Street Station at six", "Quarterly numbers attached", "IMG_20261120_1832.jpg",
	"https://avatars.example.net/abcdef123456", "PARCEL", "246810", "Northfield Bank", "+18005550143",
	"conv-7731904", "msg-5509128", "media-a8f3c1d2e4", "thumb-b7e2d9a1f0", "Garden Club",
}

func plantedMessage(id string, from int64, text string, st gmproto.MessageStatusType, parts ...*gmproto.MessageInfo) *gmproto.Message {
	return &gmproto.Message{
		MessageID: id, ConversationID: "conv-7731904", ParticipantID: "2", Timestamp: from,
		MessageStatus: &gmproto.MessageStatus{Status: st},
		MessageInfo:   append([]*gmproto.MessageInfo{{Data: &gmproto.MessageInfo_MessageContent{MessageContent: &gmproto.MessageContent{Content: text}}}}, parts...),
		SenderParticipant: &gmproto.Participant{
			ID: &gmproto.SmallInfo{Type: gmproto.IdentifierType_PHONE, Number: "+15555551234", ParticipantID: "2"}, FullName: "Rosa Delgado", FirstName: "Rosa",
		},
	}
}

func plantedConversation() *gmproto.Conversation {
	return &gmproto.Conversation{
		ConversationID: "conv-7731904", Name: "Rosa Delgado", Type: gmproto.ConversationType_RCS, Unread: true,
		LastMessageTimestamp: time.Date(2026, 11, 24, 18, 32, 0, 0, time.UTC).UnixMicro(),
		LatestMessage:        &gmproto.LatestMessage{DisplayContent: "see you at Elm Street Station at six", DisplayName: "Rosa"},
		LatestMessageID:      "msg-5509128", DefaultOutgoingID: "1", OtherParticipants: []string{"2"},
		Participants: []*gmproto.Participant{
			{ID: &gmproto.SmallInfo{Type: gmproto.IdentifierType_PHONE, Number: "+15555550000", ParticipantID: "1"}, IsMe: true, FormattedNumber: "(555) 555-0000"},
			{ID: &gmproto.SmallInfo{Type: gmproto.IdentifierType_PHONE, Number: "+15555551234", ParticipantID: "2"}, FullName: "Rosa Delgado", FirstName: "Rosa", FormattedNumber: "(555) 555-1234", AvatarHexColor: "#a8f3c1"},
		},
		GroupAvatarURL: "https://avatars.example.net/abcdef123456",
		AnotherLatestMessageReference: &gmproto.AnotherLatestMessageReference{
			Id: &gmproto.AnotherMessageID{MessageID: "msg-5509128", AnotherID: "msg-5509128"}, TimestampMS: time.Date(2026, 11, 24, 18, 32, 0, 0, time.UTC).UnixMilli(),
		},
	}
}

func plantedImage() *gmproto.MessageInfo {
	return &gmproto.MessageInfo{Data: &gmproto.MessageInfo_MediaContent{MediaContent: &gmproto.MediaContent{
		Format: gmproto.MediaFormats_IMAGE_JPEG, MediaID: "media-a8f3c1d2e4", MediaName: "IMG_20261120_1832.jpg", Size: 204800, MimeType: "image/jpeg",
		Dimensions: &gmproto.Dimensions{Width: 3000, Height: 4000}, ThumbnailMediaID: "thumb-b7e2d9a1f0",
		DecryptionKey: []byte("0123456789abcdef0123456789abcdef"), ThumbnailDecryptionKey: []byte("fedcba9876543210fedcba9876543210"), MediaData: []byte("inline preview pixels of a face"),
	}}}
}

func harvestAll(ms ...proto.Message) *realSet {
	r := newRealSet()
	for _, m := range ms {
		r.harvest(m.ProtoReflect())
	}
	return r
}

func TestNothingPlantedSurvivesAndTheSameNumberHasOneInvention(t *testing.T) {
	conv := plantedConversation()
	msg := plantedMessage("msg-5509128", conv.LastMessageTimestamp, "see you at Elm Street Station at six", gmproto.MessageStatusType_INCOMING_COMPLETE, plantedImage())
	msg.ProtoReflect().SetUnknown([]byte{0xa2, 0x06, 0x03, 'a', 'b', 'c'}) // field 100, length-delimited: a field the library's types do not know
	real := harvestAll(conv, msg)
	f := newFaker(real, 40)

	fc := f.fake(conv).(*gmproto.Conversation)
	fm := f.fake(msg).(*gmproto.Message)

	for name, m := range map[string]proto.Message{"conversation": fc, "message": fm} {
		if leaks := real.leaks(m.ProtoReflect(), name); len(leaks) > 0 {
			t.Errorf("a real value survived in %v", leaks)
		}
		data, _ := marshalOpts.Marshal(m)
		for i, p := range planted {
			if strings.Contains(string(data), p) {
				t.Errorf("%s still holds planted value number %d", name, i)
			}
		}
		if problems := fakeProblems(m.ProtoReflect(), name); len(problems) > 0 {
			t.Errorf("not made by the generator: %v", problems)
		}
	}
	if f.err != nil {
		t.Fatal(f.err)
	}

	// the same real number is the same invented number in the participant, the message and the formatted form
	other := fc.GetParticipants()[1]
	if digitsOf(other.GetFormattedNumber()) != strings.TrimPrefix(digitsOf(other.GetID().GetNumber()), "1") {
		t.Errorf("the formatted and the E.164 form of one number differ: %q %q", other.GetFormattedNumber(), other.GetID().GetNumber())
	}
	if fm.GetSenderParticipant().GetID().GetNumber() != other.GetID().GetNumber() {
		t.Error("one real number became two invented ones across objects")
	}
	if fc.GetName() != other.GetFullName() || fm.GetSenderParticipant().GetFullName() != other.GetFullName() {
		t.Error("one real name became two invented ones")
	}
	if first := strings.Fields(other.GetFullName())[0]; other.GetFirstName() != first {
		t.Errorf("the first name %q is not the first word of the full name %q", other.GetFirstName(), other.GetFullName())
	}
	if shapeOf(other.GetID().GetNumber()) != shapeOf("+15555551234") {
		t.Errorf("the number's shape changed: %q", other.GetID().GetNumber())
	}
	if shapeOf(other.GetFormattedNumber()) != shapeOf("(555) 555-1234") {
		t.Errorf("the formatted number lost its punctuation: %q", other.GetFormattedNumber())
	}

	// ids keep their shape, the participant ids that are structure stay, text keeps a rough length
	if fc.GetConversationID() == "conv-7731904" || shapeOf(fc.GetConversationID()) != shapeOf("conv-7731904") {
		t.Errorf("conversation id %q", fc.GetConversationID())
	}
	if fc.GetDefaultOutgoingID() != "1" || fc.GetOtherParticipants()[0] != "2" {
		t.Error("short participant ids are structure and stay")
	}
	if fc.GetLatestMessage().GetDisplayContent() != fm.GetMessageInfo()[0].GetMessageContent().GetContent() {
		t.Error("the same text became two different invented texts")
	}
	if n := len(fm.GetMessageInfo()[0].GetMessageContent().GetContent()); n < 20 {
		t.Errorf("the invented text is far shorter than the real one: %d", n)
	}

	// media: descriptor kept, keys and ids and names replaced, no real download key left
	media := fm.GetMessageInfo()[1].GetMediaContent()
	if media.GetMimeType() != "image/jpeg" || media.GetSize() != 204800 || media.GetDimensions().GetWidth() != 3000 || media.GetFormat() != gmproto.MediaFormats_IMAGE_JPEG {
		t.Errorf("the descriptor changed: %+v", media)
	}
	if !strings.HasSuffix(media.GetMediaName(), ".jpg") || media.GetMediaName() == "IMG_20261120_1832.jpg" {
		t.Errorf("file name %q", media.GetMediaName())
	}
	if len(media.GetDecryptionKey()) != 32 || string(media.GetDecryptionKey()) == "0123456789abcdef0123456789abcdef" {
		t.Error("the key was not replaced by one of the same length")
	}

	// times move by whole weeks, consistently
	week := int64(7 * 24 * time.Hour / time.Microsecond)
	if d := conv.GetLastMessageTimestamp() - fc.GetLastMessageTimestamp(); d != 40*week {
		t.Errorf("shift %d", d)
	}
	if d := msg.GetTimestamp() - fm.GetTimestamp(); d != 40*week {
		t.Errorf("shift %d", d)
	}
	if d := conv.GetAnotherLatestMessageReference().GetTimestampMS() - fc.GetAnotherLatestMessageReference().GetTimestampMS(); d != 40*week/1000 {
		t.Errorf("ms shift %d", d)
	}
	if len(f.Unknown) != 1 {
		t.Errorf("an unknown field should be dropped and reported: %v", f.Unknown)
	}
	// the originals are untouched: the faker works on clones
	if conv.GetName() != "Rosa Delgado" {
		t.Error("the original was changed")
	}
}

func TestBusinessSendersKeepTheirShape(t *testing.T) {
	short := &gmproto.Participant{ID: &gmproto.SmallInfo{Type: gmproto.IdentifierType_PHONE_SHORT_NO_COUNTRY, Number: "246810"}, FullName: "246810"}
	named := &gmproto.Participant{ID: &gmproto.SmallInfo{Type: gmproto.IdentifierType_ALPHA_SHORT_NO_COUNTRY, Number: "PARCEL"}, FullName: "PARCEL"}
	toll := &gmproto.Participant{ID: &gmproto.SmallInfo{Type: gmproto.IdentifierType_PHONE, Number: "+18005550143"}, FullName: "Northfield Bank"}
	real := harvestAll(short, named, toll)
	f := newFaker(real, 1)
	s, n, tl := f.fake(short).(*gmproto.Participant), f.fake(named).(*gmproto.Participant), f.fake(toll).(*gmproto.Participant)
	if got := s.GetID().GetNumber(); got == "246810" || len(got) != 6 || digitsOf(got) != got {
		t.Errorf("a short code must stay six digits: %q", got)
	}
	if got := n.GetID().GetNumber(); got == "PARCEL" || len(got) != 6 || strings.ToUpper(got) != got || digitsOf(got) != "" {
		t.Errorf("a named sender must stay six capitals: %q", got)
	}
	if got := tl.GetID().GetNumber(); got == "+18005550143" || len(got) != len("+18005550143") || !isFakePhone(got) {
		t.Errorf("a number must stay a number: %q", got)
	}
	if !isFakePerson(tl.GetFullName()) {
		t.Errorf("a name becomes an invented name: %q", tl.GetFullName())
	}
	if s.GetFullName() != s.GetID().GetNumber() || n.GetFullName() != n.GetID().GetNumber() {
		t.Error("a sender whose name is its number or its tag must keep naming itself the same way")
	}
}

func TestAGroupNameBecomesWordsNotAPersonsName(t *testing.T) {
	g := &gmproto.Conversation{ConversationID: "g1234567", Name: "Garden Club", IsGroupChat: true, OtherParticipants: []string{"2", "3"}}
	f := newFaker(harvestAll(g), 1)
	got := f.fake(g).(*gmproto.Conversation).GetName()
	if got == "Garden Club" || !isFakeWords(got) {
		t.Errorf("%q", got)
	}
}

func TestTheLeakCheckSeesWhatWasNotReplaced(t *testing.T) {
	conv := plantedConversation()
	real := harvestAll(conv)
	if leaks := real.leaks(conv.ProtoReflect(), "conversation"); len(leaks) < 5 {
		t.Fatalf("an untouched conversation must leak in many fields, saw %v", leaks)
	}
	clone := proto.Clone(conv).(*gmproto.Conversation)
	clone.Name = "Zolan Vorwick"
	clone.Participants[1].ID.Number = "+12125550142"
	if leaks := real.leaks(clone.ProtoReflect(), "c"); len(leaks) == 0 {
		t.Fatal("a partly changed conversation still leaks")
	}
}

func TestTheCheckerRefusesRealLookingValues(t *testing.T) {
	for _, s := range []string{"Rosa Delgado", "+15555551234", "see you at six"} {
		if fakeString(cShape, s) {
			t.Errorf("%q passed as invented", s)
		}
	}
	if fakeProblems(plantedConversation().ProtoReflect(), "c") == nil {
		t.Fatal("the planted conversation must fail the generator check")
	}
}

func TestAValueWithNothingToVaryIsLeftAloneAndIsNotALeak(t *testing.T) {
	// an emoji-only name once sent the generator into an endless search for an unreal value
	p := &gmproto.Participant{FullName: "❤️❤️", FirstName: "❤️", ID: &gmproto.SmallInfo{Number: "-"}}
	real := harvestAll(p)
	f := newFaker(real, 1)
	got := f.fake(p).(*gmproto.Participant)
	if got.GetFullName() != p.GetFullName() || got.GetID().GetNumber() != "-" {
		t.Errorf("%q %q", got.GetFullName(), got.GetID().GetNumber())
	}
	if leaks := real.leaks(got.ProtoReflect(), "p"); len(leaks) > 0 {
		t.Errorf("an emoji is not a real value: %v", leaks)
	}
	if f.err != nil {
		t.Fatal(f.err)
	}
}

func TestTheGeneratorIsPublicAndRepeatable(t *testing.T) {
	if fakeIDAt("dddd-lll", 7) != fakeIDAt("dddd-lll", 7) || fakeIDAt("dddd-lll", 7) == fakeIDAt("dddd-lll", 8) {
		t.Fatal("same input, same output; other input, other output")
	}
	if got := fakeNationalAt(5); got != "20255501"+"05" {
		t.Fatalf("%q", got)
	}
	if fmt.Sprint(isFakePhone("(202) 555-0105")) != "true" {
		t.Fatal("the invented number must pass its own check")
	}
}
