"use client";
import { useState } from "react";
import { Check, ChevronRight, LayoutGrid } from "lucide-react";
import {
  AVATAR_CATALOG,
  AVATAR_GROUPS,
} from "../../supabase/functions/story-api/avatars";
import { Modal } from "./ui";

const favorites = [
  "🐰", "🐻", "🐱", "🐯", "🐳", "🦋",
  "🦕", "🤖", "🍓", "🍩", "⚽", "🚀",
];
const starters = AVATAR_CATALOG.filter((a) => favorites.includes(a.emoji));

export function AvatarPicker({
  value,
  onChange,
  disabled = false,
}: {
  value: string;
  onChange: (avatar: string) => void;
  disabled?: boolean;
}) {
  const [group, setGroup] = useState<(typeof AVATAR_GROUPS)[number] | null>(null);
  const selected =
    AVATAR_CATALOG.find((a) => a.emoji === value) || AVATAR_CATALOG[0];
  const preview = starters.includes(selected) ? starters : [...starters.slice(0, -1), selected];
  return (
    <fieldset className="avatar-field" disabled={disabled}>
      <legend>
        나의 캐릭터 <span aria-live="polite">{selected.name}</span>
      </legend>
      <div className="avatar-picker">
        {preview.map((a) => (
          <button
            type="button"
            key={a.emoji}
            className={a.emoji === value ? "selected" : ""}
            aria-label={a.name}
            title={a.name}
            aria-pressed={a.emoji === value}
            onClick={() => onChange(a.emoji)}
          >
            {a.emoji}
            {a.emoji === value && <Check size={16} strokeWidth={3} aria-hidden="true" />}
          </button>
        ))}
      </div>
      <button
        type="button"
        className="avatar-more"
        aria-haspopup="dialog"
        onClick={() => setGroup(selected.group)}
      >
        <LayoutGrid size={16} aria-hidden="true" />
        캐릭터 {AVATAR_CATALOG.length}종 모두 보기
        <ChevronRight size={16} aria-hidden="true" />
      </button>
      {group && (
        <Modal className="avatar-dialog" title="나를 닮은 친구를 골라요" close={() => setGroup(null)}>
          <div className="avatar-categories" role="group" aria-label="캐릭터 종류">
            {AVATAR_GROUPS.map((g) => (
              <button
                type="button"
                key={g}
                aria-pressed={g === group}
                className={g === group ? "active" : ""}
                onClick={() => setGroup(g)}
              >
                {g}
              </button>
            ))}
          </div>
          <div className="avatar-gallery">
            {AVATAR_CATALOG.filter((a) => a.group === group).map((a) => (
              <button
                type="button"
                key={a.emoji}
                aria-pressed={a.emoji === value}
                className={a.emoji === value ? "selected" : ""}
                onClick={() => {
                  onChange(a.emoji);
                  setGroup(null);
                }}
              >
                <span aria-hidden="true">{a.emoji}</span>
                <b>{a.name}</b>
                {a.emoji === value && <Check size={16} strokeWidth={3} aria-hidden="true" />}
              </button>
            ))}
          </div>
        </Modal>
      )}
    </fieldset>
  );
}
