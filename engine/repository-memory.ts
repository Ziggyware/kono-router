export interface RepositoryMemoryEntry {
  promptHash: string;
  taskType: string;
  files: string[];
  outcomeScore: number;
}

export class RepositoryMemory {
  readonly entries: RepositoryMemoryEntry[] = [];

  add(entry: RepositoryMemoryEntry): void {
    this.entries.push(entry);
  }

  findByTask(taskType: string): RepositoryMemoryEntry[] {
    return this.entries
      .filter(x => x.taskType === taskType)
      .sort((a,b) => b.outcomeScore - a.outcomeScore);
  }
}
