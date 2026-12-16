import type { BootstrapData } from './types';

export interface DisplayTerms {
  site: string;
  rewards: Record<string, string>;
  version: number;
}

export function labelsFor(boot: BootstrapData, date = boot.today, end = date) {
  const { site, rewards } = boot.terms;
  const month = date.slice(0, 7);
  let reward = '灵石';
  for (const key of Object.keys(rewards).sort()) {
    if (key <= month) reward = rewards[key];
    else if (key <= end.slice(0, 7) && rewards[key] !== reward) return { site, reward: '奖励', mixed: true };
  }
  return { site, reward, mixed: false };
}
