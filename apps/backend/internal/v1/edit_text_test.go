package v1

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/timestarry/duallane/apps/backend/internal/workspace/messages"
)

func TestEditBlocksKeepOnlyUnchangedRecipients(t *testing.T) {
	text := func(s string) EditTextBlock { return EditTextBlock{Type: "text", Text: s} }
	one := EditTextBlock{Type: "mention", UserID: "usr_1", Label: "小周"}
	two := EditTextBlock{Type: "mention", UserID: "usr_2", Label: "小周"}
	personal := EditTextBlock{Type: "mention", UserID: "usr_3", Label: "所有人"}
	original := []EditTextBlock{one, text(" "), two, text(" 确认下"), {Type: "attachment"}}
	for _, tc := range []struct {
		name   string
		before []EditTextBlock
		after  string
		blocks []EditTextBlock
		want   []EditTextBlock
	}{
		{"remove first namesake", original, "@小周 好", []EditTextBlock{two, text(" 好")}, []EditTextBlock{two, text(" 好")}},
		{"leave literal", original, "@小周 好", []EditTextBlock{text("@小周 好")}, []EditTextBlock{text("@小周 好")}},
		{"legacy ambiguous namesake", original, "@小周 确认下", nil, nil},
		{"legacy append", original, "@小周 @小周 确认下 **时间**", nil, []EditTextBlock{one, text(" "), two, text(" 确认下 **时间**")}},
		{"legacy preserve suffix", original, "请 @小周 @小周 确认下", nil, []EditTextBlock{text("请 "), one, text(" "), two, text(" 确认下")}},
		{"legacy rename", []EditTextBlock{one}, "@小周末", nil, []EditTextBlock{text("@小周末")}},
		{"legacy mail address", []EditTextBlock{one}, "team@小周.cn", nil, []EditTextBlock{text("team@小周.cn")}},
		{"legacy address ending with a name", []EditTextBlock{one}, "team@小周", nil, []EditTextBlock{text("team@小周")}},
		{"legacy no blocks", nil, "普通文字", nil, []EditTextBlock{text("普通文字")}},
		{"legacy personal", []EditTextBlock{personal}, "@所有人 明天", nil, []EditTextBlock{personal, text(" 明天")}},
		{"keep broadcast and personal", []EditTextBlock{personal, text(" @all.")}, "@所有人 @all! 见", []EditTextBlock{personal, text(" @all! 见")}, []EditTextBlock{personal, text(" @all! 见")}},
		{"do not widen audience", []EditTextBlock{personal}, "@所有人 明天", []EditTextBlock{text("@所有人 明天")}, nil},
		{"do not widen by alias", []EditTextBlock{personal}, "啊 @ALL! 明天", []EditTextBlock{text("啊 @ALL! 明天")}, nil},
		{"personal removed near mail", []EditTextBlock{personal}, "team@all.test", []EditTextBlock{text("team@all.test")}, []EditTextBlock{text("team@all.test")}},
		{"invent recipient", original, "@小周", []EditTextBlock{{Type: "mention", UserID: "other", Label: "小周"}}, nil},
		{"redirect to group", original, "@小周", []EditTextBlock{{Type: "mention", UserID: "all", Label: "小周"}}, nil},
		{"relabel", original, "@另一个人", []EditTextBlock{{Type: "mention", UserID: "usr_2", Label: "另一个人"}}, nil},
		{"duplicate", original, "@小周 @小周", []EditTextBlock{two, text(" "), two}, nil},
		{"swap", original, "@小周 @小周", []EditTextBlock{two, text(" "), one}, nil},
		{"cannot flatten card", []EditTextBlock{{Type: "card"}}, "abc", nil, nil},
		{"cannot flatten emoji", []EditTextBlock{{Type: "emoji"}}, "abc", nil, nil},
		{"cannot supply links", original, "https://example.test", []EditTextBlock{{Type: "link", Text: "https://example.test"}}, nil},
		{"attachment injection", original, "abc", []EditTextBlock{text("abc"), {Type: "attachment"}}, nil},
		{"mismatched preview", original, "@小周", []EditTextBlock{text("@小乔")}, nil},
		{"empty list", original, "abc", []EditTextBlock{}, nil},
		{"split address", original, "team@all.test", []EditTextBlock{text("team"), text("@all.test")}, nil},
		{"ambiguous field", original, "x", []EditTextBlock{{Type: "text", Text: "x", UserID: "usr_1"}}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stored, err := json.Marshal(map[string]any{"blocks": tc.before})
			if err != nil {
				t.Fatal(err)
			}
			out, err := textEditBlocks(stored, MessageTextEdit{PlainText: tc.after, Blocks: tc.blocks})
			if tc.want == nil {
				if !errors.Is(err, ErrInvalidInput) || out != nil {
					t.Fatalf("unsafe edit accepted: %v %v", out, err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			got, err := json.Marshal(out)
			if err != nil {
				t.Fatal(err)
			}
			var decoded []EditTextBlock
			if err := json.Unmarshal(got, &decoded); err != nil || !reflect.DeepEqual(decoded, tc.want) {
				t.Fatalf("unexpected retained recipients: %s %v", got, err)
			}
		})
	}
}

func TestEditSourceRetainsLinkTextAndMember(t *testing.T) {
	for _, tc := range []struct {
		label  string
		source string
	}{
		{"流程表", "[流程表](https://example.test/plan)"},
		{"", "https://example.test/plan"},
		{"https://example.test/plan", "https://example.test/plan"},
	} {
		saved, err := json.Marshal(messages.Content{Blocks: []messages.Block{
			{Type: "link", Label: tc.label, URL: "https://example.test/plan"},
			{Type: "text", Text: " "},
			{Type: "mention", UserID: "member", Label: "林溪"},
			{Type: "attachment", AttachmentID: "plan"},
		}})
		if err != nil {
			t.Fatal(err)
		}
		want := []messages.Block{
			{Type: "text", Text: tc.source + " "},
			{Type: "mention", UserID: "member", Label: "林溪"},
			{Type: "text", Text: " 请查收"},
		}
		for _, supplied := range [][]EditTextBlock{nil, {
			{Type: "text", Text: tc.source + " "},
			{Type: "mention", UserID: "member", Label: "林溪"},
			{Type: "text", Text: " 请查收"},
		}} {
			got, err := textEditBlocks(saved, MessageTextEdit{
				PlainText: tc.source + " @林溪 请查收", Blocks: supplied,
			})
			if err != nil || !reflect.DeepEqual(got, want) {
				t.Fatalf("link with label %q: %v, %v", tc.label, got, err)
			}
		}
	}
}

func TestEditTextUnicodeLimits(t *testing.T) {
	svc := NewService(&stubRepo{})
	for _, tc := range []struct {
		name string
		text string
		ok   bool
	}{
		{"Chinese within send limit", strings.Repeat("新", messages.MaxMessageTextCodePoints), true},
		{"too many characters", strings.Repeat("字", messages.MaxMessageTextCodePoints+1), false},
		{"exact byte limit", strings.Repeat("😀", messages.MaxMessageTextBytes/4), true},
		{"one byte over", strings.Repeat("😀", messages.MaxMessageTextBytes/4) + "x", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result, err := svc.EditMessage(t.Context(), "me", "m", MessageTextEdit{PlainText: tc.text})
			if tc.ok && (err != nil || result.PlainText != tc.text) || !tc.ok && !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("unexpected edit outcome: %d bytes, %v", len(result.PlainText), err)
			}
		})
	}
}
