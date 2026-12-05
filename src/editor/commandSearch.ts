interface SearchableCommand {
  label: string;
  group?: string;
  detail?: string;
  keywords?: string;
}

interface Match {
  score: number;
  positions: number[];
}

const fields = ["label", "keywords", "group", "detail"] as const;
const penalties = { label: 0, keywords: 24, group: 29, detail: 34 };
const word = /[\p{L}\p{N}]/u;
const fold = (character: string) => character.toLocaleLowerCase();

function matchTerm(text: string[], term: string[]): Match | undefined {
  if (term.length > text.length) return;
  let best: Match | undefined;
  for (
    let start = text.indexOf(term[0]!);
    start >= 0 && start <= text.length - term.length;
    start = text.indexOf(term[0]!, start + 1)
  ) {
    const positions = [start];
    let end = start;
    for (let i = 1; i < term.length; i++) {
      end = text.indexOf(term[i]!, end + 1);
      if (end < 0) break;
      positions.push(end);
    }
    if (end < 0) break;

    const gaps = end - start + 1 - term.length;
    const atBoundary = (position: number) =>
      position === 0 || !word.test(text[position - 1]!);
    const score =
      gaps === 0
        ? term.length === text.length
          ? 110
          : start === 0
            ? 100
            : atBoundary(start)
              ? 85
              : 70
        : 42 +
          Math.min(4, positions.filter(atBoundary).length) * 3 -
          Math.min(16, gaps);
    if (!best || score > best.score) best = { score, positions };
  }
  return best;
}

function parts(text: string, positions: Set<number>) {
  if (!positions.size) return [{ text, highlighted: false }];
  const segments: { text: string; highlighted: boolean }[] = [];
  Array.from(text).forEach((character, index) => {
    const highlighted = positions.has(index);
    const previous = segments[segments.length - 1];
    if (previous?.highlighted === highlighted) previous.text += character;
    else segments.push({ text: character, highlighted });
  });
  return segments;
}

/** Rank direct label matches first. Word boundaries and short gaps favor
 * abbreviations over loosely scattered letters. */
export function rankCommands<T extends SearchableCommand>(
  commands: readonly T[],
  query: string,
) {
  const phrase = query.trim().toLocaleLowerCase().replace(/\s+/g, " ");
  const terms = phrase
    ? phrase.split(" ").map((term) => Array.from(term, fold))
    : [];
  return commands
    .flatMap((command) => {
      const positions = {
        label: new Set<number>(),
        group: new Set<number>(),
        detail: new Set<number>(),
      };
      let score = 0;
      if (terms.length) {
        const searchable = fields.map((field) =>
          Array.from(command[field] ?? "", fold),
        );
        for (const term of terms) {
          let best = 0;
          for (const [i, field] of fields.entries()) {
            const match = matchTerm(searchable[i]!, term);
            if (!match) continue;
            best = Math.max(best, match.score - penalties[field] + 10);
            if (field !== "keywords")
              for (const position of match.positions)
                positions[field].add(position);
          }
          if (!best) return [];
          score += best;
        }
        const label = command.label.toLocaleLowerCase();
        if (label === phrase) score += 100;
        else if (label.startsWith(phrase)) score += 30;
      }
      return [
        {
          command,
          score,
          label: parts(command.label, positions.label),
          group: parts(command.group ?? "", positions.group),
          detail: parts(command.detail ?? "", positions.detail),
        },
      ];
    })
    .sort((a, b) => b.score - a.score);
}
