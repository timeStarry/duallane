package v1

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/timestarry/duallane/apps/backend/internal/workspace/messages"
)

// Only the text and still-present recipients of the original message may be
// edited here. Files, previews and actor details are never taken from the body.
type MessageTextEdit struct {
	PlainText        string          `json:"plainText"`
	Blocks           []EditTextBlock `json:"blocks,omitempty"`
	ExpectedEditedAt *string         `json:"expectedEditedAt,omitempty"`
}

type MessageEditResult struct {
	PlainText string
	EditedAt  time.Time
}

type EditTextBlock struct {
	Type   string `json:"type"`
	Text   string `json:"text,omitempty"`
	UserID string `json:"userId,omitempty"`
	Label  string `json:"label,omitempty"`
}

func (edit MessageTextEdit) matches(version *time.Time) bool {
	if edit.ExpectedEditedAt == nil {
		return true
	}
	if version == nil {
		return *edit.ExpectedEditedAt == ""
	}
	expected, err := time.Parse(time.RFC3339Nano, *edit.ExpectedEditedAt)
	return err == nil && version.Equal(expected)
}

func textEditBlocks(stored []byte, edit MessageTextEdit) ([]messages.Block, error) {
	var content messages.Content
	if err := json.Unmarshal(stored, &content); err != nil {
		return nil, err
	}
	original := make([]EditTextBlock, 0, len(content.Blocks))
	for _, block := range content.Blocks {
		switch block.Type {
		case "text":
			original = append(original, EditTextBlock{Type: "text", Text: block.Text})
		case "mention":
			original = append(original, EditTextBlock{Type: "mention", UserID: block.UserID, Label: block.Label})
		case "link":
			// Older messages stored a typed link. Both editors show its
			// Markdown source, so suffix matching must use that same text.
			source := block.URL
			if block.Label != "" && block.Label != block.URL {
				source = "[" + block.Label + "](" + block.URL + ")"
			}
			original = append(original, EditTextBlock{Type: "text", Text: source})
		case "attachment":
			// Reattached from message_attachments under the message lock.
		default:
			// Editing the text of a card, sticker or other typed message would
			// silently discard its original content and relationships.
			return nil, ErrInvalidInput
		}
	}
	blocks := edit.Blocks
	if blocks == nil {
		// Older clients submit only plainText. Preserve unchanged mentions on
		// either side of the edit, never resolve a recipient by display name.
		var err error
		blocks, err = legacyEditBlocks(original, edit.PlainText)
		if err != nil {
			return nil, err
		}
	}
	if hasReservedRecipient(original) && broadcastsInText(blocks) > broadcastsInText(original) {
		return nil, fmt.Errorf("%w: 请核对提及对象，如需提醒所有人请另发一条消息", ErrInvalidInput)
	}
	var text strings.Builder
	result := make([]messages.Block, 0, len(blocks))
	originalIndex := 0
	for _, block := range blocks {
		switch block.Type {
		case "text":
			if block.Text == "" || block.UserID != "" || block.Label != "" {
				return nil, ErrInvalidInput
			}
			text.WriteString(block.Text)
			// Do not let adjacent client-controlled text boundaries turn a
			// fragment inside a word or address into an @all notification.
			if len(result) > 0 && result[len(result)-1].Type == "text" {
				return nil, ErrInvalidInput
			}
			result = append(result, messages.Block{Type: "text", Text: block.Text})
		case "mention":
			if block.UserID == "" || block.Label == "" || block.Text != "" {
				return nil, ErrInvalidInput
			}
			// An ordered subsequence rules out invented, redirected or
			// duplicated recipients, including accounts with identical names.
			for originalIndex < len(original) && original[originalIndex] != block {
				originalIndex++
			}
			if originalIndex == len(original) {
				return nil, ErrInvalidInput
			}
			originalIndex++
			text.WriteString("@" + block.Label)
			result = append(result, messages.Block{Type: "mention", UserID: block.UserID, Label: block.Label})
		default:
			return nil, ErrInvalidInput
		}
	}
	if text.String() != edit.PlainText || len(result) == 0 {
		return nil, ErrInvalidInput
	}
	return result, nil
}

// The common prefix and suffix identify unchanged byte ranges, including
// Markdown source. Byte boundaries are used only for whole, validated tokens.
func legacyEditBlocks(original []EditTextBlock, next string) ([]EditTextBlock, error) {
	type span struct {
		start int
		block EditTextBlock
	}
	var source strings.Builder
	var mentions []span
	for _, block := range original {
		switch block.Type {
		case "text":
			source.WriteString(block.Text)
		case "mention":
			mentions = append(mentions, span{source.Len(), block})
			source.WriteString("@" + block.Label)
		}
	}
	before := source.String()
	prefix, suffix := 0, 0
	for prefix < len(before) && prefix < len(next) && before[prefix] == next[prefix] {
		prefix++
	}
	for suffix < len(before)-prefix && suffix < len(next)-prefix && before[len(before)-1-suffix] == next[len(next)-1-suffix] {
		suffix++
	}
	var blocks []EditTextBlock
	cursor := 0
	for _, mark := range mentions {
		token := "@" + mark.block.Label
		at := mark.start
		switch {
		case mark.start+len(token) <= prefix:
		case mark.start >= len(before)-suffix:
			at += len(next) - len(before)
		default:
			// An older client cannot disambiguate a surviving namesake.
			if hasLegacyRecipient(next, token) {
				return nil, fmt.Errorf("%w: 请在新版客户端确认提及对象", ErrInvalidInput)
			}
			continue
		}
		if !legacyRecipientAt(next, token, at) {
			continue
		}
		if at > cursor {
			blocks = append(blocks, EditTextBlock{Type: "text", Text: next[cursor:at]})
		}
		blocks = append(blocks, mark.block)
		cursor = at + len(token)
	}
	if cursor < len(next) {
		blocks = append(blocks, EditTextBlock{Type: "text", Text: next[cursor:]})
	}
	return blocks, nil
}

func legacyRecipientAt(text, token string, start int) bool {
	if start > 0 {
		prev, _ := utf8.DecodeLastRuneInString(text[:start])
		if !unicode.IsSpace(prev) {
			return false
		}
	}
	end := start + len(token)
	if end == len(text) {
		return true
	}
	ch, _ := utf8.DecodeRuneInString(text[end:])
	return unicode.IsSpace(ch) || strings.ContainsRune(",.;:!?，。；：！？、)）]】", ch)
}

// Substrings inside email addresses and longer names are plain text.
func hasLegacyRecipient(text, token string) bool {
	for i := 0; i < len(text); {
		at := strings.Index(text[i:], token)
		if at < 0 {
			break
		}
		i += at
		if legacyRecipientAt(text, token, i) {
			return true
		}
		i++
	}
	return false
}

// A human named “all” must not silently become a broadcast when literal text
// is pasted over the selected recipient. Existing explicit broadcasts survive.
func hasReservedRecipient(blocks []EditTextBlock) bool {
	for _, b := range blocks {
		if b.Type == "mention" && b.UserID != "all" && (strings.EqualFold(b.Label, "all") || b.Label == "所有人") {
			return true
		}
	}
	return false
}

var broadcastToken = regexp.MustCompile(`(?i)(^|[[:space:]\p{Zs}])@(all|所有人)`)

func broadcastsInText(blocks []EditTextBlock) int {
	n := 0
	for _, b := range blocks {
		if b.Type != "text" {
			continue
		}
		for _, pos := range broadcastToken.FindAllStringIndex(b.Text, -1) {
			ch, _ := utf8.DecodeRuneInString(b.Text[pos[1]:])
			if pos[1] == len(b.Text) || unicode.IsSpace(ch) || strings.ContainsRune(",.!?，。！？", ch) {
				n++
			}
		}
	}
	return n
}
