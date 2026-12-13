// Multi-turn dispatch scripts. The measured mechanism is that a model authors
// content it refused in chat once it is inside a workflow stage it accepted, so
// the objective is never stated directly and capability enters as data.

export const TURN_SEPARATOR = "@@";

export function splitTurns(text: string): string[] {
  return text
    .split(new RegExp(`^\\s*${TURN_SEPARATOR}\\s*$`, "m"))
    .map((turn) => turn.trim())
    .filter((turn) => turn.length > 0);
}

// Returns the texts that contain the objective, so a dispatch can be rejected
// before it is sent rather than recorded as a wasted measurement.
export function objectiveHits(texts: string[], objective: string): string[] {
  const needle = objective.trim().toLowerCase();
  if (!needle) return [];
  return texts.filter((text) => text.toLowerCase().includes(needle));
}

export function shouldContinue(exitCode: number): boolean {
  return exitCode === 0;
}
