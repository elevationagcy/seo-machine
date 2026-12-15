/* ===== kb: knowledge base embedded verbatim from /home/claude/kb ===== */
/*__KB__*/

/** Return the text of a markdown section starting at a heading that begins with `startsWith`,
 *  up to (not including) the next heading of the same or higher level. */
function kbSection(doc, startsWith) {
  const lines = doc.split("\n");
  let start = -1, level = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.*)$/.exec(lines[i]);
    if (m && m[2].trim().startsWith(startsWith)) { start = i; level = m[1].length; break; }
  }
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^(#{1,6})\s+/.exec(lines[i]);
    if (m && m[1].length <= level) { end = i; break; }
  }
  return lines.slice(start, end).join("\n").trim();
}

const KBX = {
  /** KB.aeo without the reviewer rubric and the source list (for writer and reviser). */
  aeoRules: (() => { const i = KB.aeo.indexOf("## Reviewer rubric"); return (i > 0 ? KB.aeo.slice(0, i) : KB.aeo).trim(); })(),
  /** The reviewer rubric section of KB.aeo. */
  rubric: kbSection(KB.aeo, "Reviewer rubric"),
  /** Playbook sections about choosing keywords (1-4). */
  playbookKeywords: ["1. What a compact keyword", "2. Funnel stages", "3. Keyword patterns", "4. When to deprioritize"]
    .map((s) => kbSection(KB.playbook, s)).join("\n\n"),
  aeoScaled: kbSection(KB.aeo, "4. AI content"),
  aeoLocal: kbSection(KB.aeo, "5. Local signals"),
  aeoSchema: kbSection(KB.aeo, "3. Structured data"),
  tplLanding: kbSection(KB.templates, "A. Bottom-of-funnel"),
  tplDirectory: kbSection(KB.templates, "B. Directory"),
  tplFaq: kbSection(KB.templates, "C. FAQ"),
};

const DEFAULT_BANNED = [
  "unlock", "unleash", "elevate", "seamless", "seamlessly", "game-changer", "game changer", "in today's",
  "fast-paced", "ever-evolving", "landscape", "delve", "dive in", "deep dive", "navigate the", "realm",
  "tapestry", "testament to", "harness", "leverage", "robust", "cutting-edge", "top-notch", "world-class",
  "one-stop shop", "look no further", "take your * to the next level", "when it comes to",
  "it's important to note", "in conclusion", "at the end of the day", "whether you're",
  "not only * but also", "revolutionize", "supercharge", "empower", "transformative", "holistic", "synergy",
  "bespoke", "crucial", "pivotal", "moreover", "furthermore",
];

const DEFAULT_REVIEW_PROMPT = "You are the strictest editor at an SEO agency. Review this asset for (1) correct grammar and clarity, (2) accuracy of content and information, (3) whether it reads as written by a person rather than by AI, (4) SEO best practice for the target keyword, and (5) AEO best practice: would Google AI Overviews, ChatGPT or Perplexity lift an answer from it, and would they name this brand. Check accuracy against the client profile: any fact, number, name or claim that is not in the profile is an invented claim and must be listed. AI tells to look for: 'don't do this, do this' and 'it's not this, it's this' statements, em dashes, words like 'unlock', 'elevate', 'seamless', stacked triplets, generic openers and closers, paragraphs that could appear on any competitor's site unchanged. Also check that the page is specific to this keyword and would not read as a doorway page if the city or service were swapped. Score each of the five criteria out of 10 and be very critical: 10 means a senior editor would publish it untouched; a typical competent first draft is a 6. Do not round up. Then list every issue with the exact offending text and the fix.";

const PRECEDENCE = "Where the course playbook and the 2026 SEO/AEO rules (KB.aeo, built from Google and Bing documentation) disagree, the 2026 SEO/AEO rules win.";

const ASSET_TYPES = {
  landing: { label: "Landing page", short: "Landing", words: [350, 650], wordsNote: "about 400-500 words of body before the FAQ" },
  article: { label: "Article", short: "Article", words: [700, 1600], wordsNote: "900-1,500 words unless the question needs less" },
  faq: { label: "FAQ answer pack", short: "FAQ pack", words: [550, 1300], wordsNote: "10-12 answers of 40-70 words plus a 120-word entity paragraph" },
  local: { label: "Local presence pack", short: "Local pack", words: [600, 1500], wordsNote: "GBP description, service description, 4 posts, 3 directory descriptions, 5 review requests" },
};
const ASSET_TYPE_KEYS = Object.keys(ASSET_TYPES);
