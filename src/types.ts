export interface CookieEntry {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string | null;
  expirationDate?: number;
}

export interface PrSocialAccount {
  id: number;
  platform: string;
  username: string;
  profile_url?: string;
  status: string;
  followers?: number;
  task_count?: number;
  is_default?: boolean;
}

export interface PrSocialUser {
  id: number;
  email: string;
  username: string;
  balance: number;
  role: string;
  status: string;
}

export interface InstagramAccountInfo {
  user_id_str: string;
  username: string;
  full_name: string;
}

export interface LoginCheckResponse {
  ok: boolean;
  prSocial: {
    authenticated: boolean;
    error?: string;
    user?: PrSocialUser;
    instagramAccounts: PrSocialAccount[];
    todayStats?: { sum: number; tasks: number };
    instagramLevel?: { grade: string; score: number };
    siteKinds?: Record<string, number>;
  };
  instagram: {
    authenticated: boolean;
    error?: string;
    account?: InstagramAccountInfo;
  };
  accountsMatch: boolean;
}

export interface PrTaskItem {
  id: number;
  platform: string;
  action: 'follow' | 'like' | 'comment' | 'comment_custom' | string;
  label: string;
  target: string;
  reward: number;
  left: number;
  level: string | null;
  verificationMode: 'api-check' | 'screenshot';
}

export interface ActiveTaskState {
  order_id: number;
  platform: string;
  action: string;
  label: string;
  target: string;
  target_url: string;
  reward: number;
  comment?: string;
  send_after?: string;
  held_until?: string;
  site_check?: boolean;
  checking?: boolean;
  attempts?: number;
  account?: string;
}

export interface TaskListResponse {
  ok: boolean;
  error?: string;
  balance?: number;
  totalInstagram?: number;
  filteredCount?: number;
  cooldownSec?: number;
  active?: ActiveTaskState | null;
  siteKinds?: Record<string, number>;
  tasks: PrTaskItem[];
}

export interface MyTaskHistoryRow {
  id: number;
  order_id: number;
  status: string;
  platform: string;
  action: string;
  label: string;
  target: string;
  target_url: string;
  at: string;
  reward: number;
  paid: boolean;
  shot?: string;
}
