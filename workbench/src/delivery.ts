export type ExportProblem = {
  code: string; message: string; episode?: string; cue_id?: string; issue_id?: string;
  task_id?: string; related_episodes?: string[];
};

export function groupDeliveryProblems(problems: ExportProblem[]) {
  const groups = new Map<string, ExportProblem[]>();
  for (const problem of problems) {
    const id = problem.cue_id ?? problem.issue_id ?? problem.task_id ?? [problem.code,problem.episode,problem.message].join(':');
    const group = groups.get(id);
    if (group) group.push(problem); else groups.set(id,[problem]);
  }
  return groups;
}

export function problemInEpisode(problem: ExportProblem, episode: string, episodes: string[]) {
  if (!episode) return true;
  if (problem.related_episodes?.length) return problem.related_episodes.includes(episode);
  return !problem.episode || !episodes.includes(problem.episode) || problem.episode === episode;
}
