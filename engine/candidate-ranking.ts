export interface CandidateScore {
  correctness: number;
  safety: number;
  minimality: number;
  performance: number;
  elegance: number;
}

export interface RankedCandidate {
  id: string;
  score: CandidateScore;
}

export function compareCandidates(a: RankedCandidate,b: RankedCandidate): number {
  return (
    b.score.correctness - a.score.correctness ||
    b.score.safety - a.score.safety ||
    b.score.minimality - a.score.minimality ||
    b.score.performance - a.score.performance ||
    b.score.elegance - a.score.elegance
  );
}
