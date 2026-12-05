const placeholders = {
  null: { kind: "null", label: "NULL" },
  empty: { kind: "empty", label: "(empty)" },
  default: { kind: "default", label: "<default>" },
} as const;

export function resultValuePlaceholder(
  value?: { isNull: boolean; text: string; truncated?: boolean } | null,
  useDefault = false,
) {
  if (useDefault) return placeholders.default;
  if (value?.isNull) return placeholders.null;
  if (value?.text === "" && !value.truncated) return placeholders.empty;
}
