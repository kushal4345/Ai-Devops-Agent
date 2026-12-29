import React, { useState, useEffect, useCallback } from 'react';
import {
  GitFork,
  GitPullRequest,
  Search,
  CircleDot,
  FileText,
  Radar,
  Wrench,
  ExternalLink,
  Loader,
  RefreshCw,
  MessageSquare,
  ShieldAlert,
  ArrowUpRight,
  Check,
  Sparkles,
  BookOpen,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { getForkedRepositories, getRepositories, getUpstreamIssues } from '../api/github';
import { createJob } from '../api/jobs';

const AUDIT_PRESETS = [
  { id: 'all', label: 'Bugs & Edge Cases', prompt: 'General bugs, logic flaws, null-pointer crashes, and unhandled edge cases' },
  { id: 'security', label: 'Security & Auth', prompt: 'Security vulnerabilities, injection risks, auth bypasses, and secret leaks' },
  { id: 'reliability', label: 'Error Handling', prompt: 'Broken error handling, unhandled promise rejections, and crash paths' },
  { id: 'performance', label: 'Performance & Leaks', prompt: 'Performance bottlenecks, N+1 queries, and memory or resource leaks' },
  { id: 'api', label: 'API & Validation', prompt: 'Missing input validation, broken API contracts, and data consistency bugs' },
];

const LANG_COLORS = {
  JavaScript: '#e8c547',
  TypeScript: '#4b9cd3',
  Python: '#4b8bbe',
  Go: '#36b5c5',
  Rust: '#d97757',
  Java: '#c87d4b',
  Ruby: '#c45555',
  PHP: '#777bb3',
  'C++': '#d96c8a',
  'C#': '#52a452',
};

const formatRelative = (dateStr) => {
  if (!dateStr) return '';
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  if (mins < 60) return `${Math.max(1, mins)}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days < 30) return `${days}d ago`;
  return new Date(dateStr).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
};

export default function OpenSourceStudio({ initialRepo = null }) {
  const navigate = useNavigate();

  // Repo list state (Forked repos by default, with optional toggle to include all repos)
  const [repoScope, setRepoScope] = useState('forks'); // 'forks' | 'all'
  const [repos, setRepos] = useState([]);
  const [repoSearch, setRepoSearch] = useState('');
  const [loadingRepos, setLoadingRepos] = useState(true);
  const [repoError, setRepoError] = useState('');

  // Selected repo + upstream metadata + issues
  const [selectedRepo, setSelectedRepo] = useState(initialRepo);
  const [upstreamMeta, setUpstreamMeta] = useState(null);
  const [upstreamIssues, setUpstreamIssues] = useState([]);
  const [loadingIssues, setLoadingIssues] = useState(false);
  const [issuesError, setIssuesError] = useState('');
  const [issueSearch, setIssueSearch] = useState('');

  // Contribution Mode: 'solve' (solve existing/pasted issue) | 'find' (audit & raise issue)
  const [mode, setMode] = useState('solve');

  // Solve Issue sub-state
  const [issueInputMode, setIssueInputMode] = useState('browse'); // 'browse' | 'manual'
  const [selectedIssue, setSelectedIssue] = useState(null);
  const [manualTitle, setManualTitle] = useState('');
  const [manualBody, setManualBody] = useState('');
  const [manualIssueNumber, setManualIssueNumber] = useState('');
  const [targetPrRepo, setTargetPrRepo] = useState('upstream'); // 'upstream' | 'fork'
  const [autoCommentIssue, setAutoCommentIssue] = useState(true);

  // Find & Raise Issue sub-state
  const [auditPreset, setAuditPreset] = useState(AUDIT_PRESETS[0].id);
  const [customAuditNote, setCustomAuditNote] = useState('');
  const [autoCreateIssue, setAutoCreateIssue] = useState(false);

  // Submission
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  // Sync if user jumped in from a forked repo in Repositories tab
  useEffect(() => {
    if (initialRepo) {
      setSelectedRepo(initialRepo);
      if (!initialRepo.isFork) {
        setRepoScope('all');
      }
    }
  }, [initialRepo]);

  // Load repositories for the left rail
  const loadRepos = useCallback(async () => {
    setLoadingRepos(true);
    setRepoError('');
    try {
      const data =
        repoScope === 'forks'
          ? await getForkedRepositories()
          : await getRepositories({ page: 1, perPage: 30 });
      setRepos(data);
      setSelectedRepo((current) => {
        if (current) return current;
        return data.length > 0 ? data[0] : null;
      });
    } catch (err) {
      console.error('Failed to load OSS repos:', err);
      setRepoError('Could not load repositories from GitHub.');
    } finally {
      setLoadingRepos(false);
    }
  }, [repoScope]);

  useEffect(() => {
    loadRepos();
  }, [loadRepos]);

  // Load upstream info + issues whenever selectedRepo changes
  const fetchIssuesForRepo = useCallback(async (repo) => {
    if (!repo) return;
    setLoadingIssues(true);
    setIssuesError('');
    setSelectedIssue(null);

    const owner = repo.owner || repo.fullName.split('/')[0];

    try {
      const data = await getUpstreamIssues(owner, repo.name);
      setUpstreamMeta(data.upstream || null);
      setUpstreamIssues(data.issues || []);
      if (data.issuesDisabled) {
        setIssuesError(`GitHub Issues are disabled on ${data.upstream?.fullName || repo.fullName}.`);
      }
      if (!data.fork?.isFork) {
        setTargetPrRepo('fork');
      } else {
        setTargetPrRepo('upstream');
      }
    } catch (err) {
      console.error('Failed to load upstream issues via backend:', err);

      // Fallback for public repositories (e.g., if backend is still deploying on Render or org restricts OAuth)
      try {
        const detailsRes = await fetch(
          `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo.name)}`,
          { headers: { Accept: 'application/vnd.github+json' } }
        );

        let targetFullName = repo.parent?.fullName || repo.fullName;
        let resolvedUpstream = repo.parent || null;
        let isFork = Boolean(repo.isFork);

        if (detailsRes.ok) {
          const det = await detailsRes.json();
          isFork = Boolean(det.fork);
          const target =
            det.fork && det.parent && det.parent.has_issues !== false
              ? det.parent
              : det.fork && det.source && det.source.has_issues !== false
                ? det.source
                : det.parent || det;
          targetFullName = target.full_name;
          resolvedUpstream = {
            id: target.id,
            owner: target.owner?.login,
            name: target.name,
            fullName: target.full_name,
            defaultBranch: target.default_branch,
            url: target.html_url,
            description: target.description || '',
            openIssuesCount: target.open_issues_count || 0,
            stargazersCount: target.stargazers_count || 0,
          };
        }

        const [tOwner, tName] = targetFullName.split('/');
        const pubRes = await fetch(
          `https://api.github.com/repos/${encodeURIComponent(tOwner)}/${encodeURIComponent(tName)}/issues?state=open&sort=updated&direction=desc&per_page=100`,
          { headers: { Accept: 'application/vnd.github+json' } }
        );

        if (pubRes.ok) {
          const rawPub = await pubRes.json();
          const sanitized = (Array.isArray(rawPub) ? rawPub : [])
            .filter((item) => !item.pull_request)
            .map((issue) => ({
              id: issue.id,
              number: issue.number,
              title: issue.title,
              body: issue.body || '',
              state: issue.state,
              url: issue.html_url,
              author: issue.user?.login || 'unknown',
              authorAvatar: issue.user?.avatar_url || null,
              commentsCount: issue.comments || 0,
              createdAt: issue.created_at,
              updatedAt: issue.updated_at,
              labels: (issue.labels || []).map((l) => ({
                name: typeof l === 'string' ? l : l.name,
                color: typeof l === 'string' ? '64748b' : l.color || '64748b',
              })),
            }));
          setUpstreamMeta(resolvedUpstream);
          setUpstreamIssues(sanitized);
          setTargetPrRepo(isFork ? 'upstream' : 'fork');
          return;
        }
      } catch (fallbackErr) {
        console.warn('Public GitHub fallback also failed:', fallbackErr);
      }

      const backendMsg = err?.response?.data?.error;
      const status = err?.response?.status;
      const detail = backendMsg
        ? backendMsg
        : status === 404
          ? 'Backend endpoint not found (Render may still be finishing deployment).'
          : 'Could not fetch issues from the upstream repository.';
      setIssuesError(`${detail} You can still paste an issue description manually.`);
      setUpstreamMeta(repo.parent || null);
      setUpstreamIssues([]);
    } finally {
      setLoadingIssues(false);
    }
  }, []);

  useEffect(() => {
    if (selectedRepo) {
      fetchIssuesForRepo(selectedRepo);
    }
  }, [selectedRepo, fetchIssuesForRepo]);

  const filteredRepos = repos.filter((r) => {
    if (!repoSearch.trim()) return true;
    const q = repoSearch.toLowerCase();
    return (
      r.fullName.toLowerCase().includes(q) ||
      (r.parent?.fullName && r.parent.fullName.toLowerCase().includes(q)) ||
      (r.description && r.description.toLowerCase().includes(q))
    );
  });

  const filteredIssues = upstreamIssues.filter((issue) => {
    if (!issueSearch.trim()) return true;
    const q = issueSearch.toLowerCase();
    return (
      issue.title.toLowerCase().includes(q) ||
      String(issue.number).includes(q) ||
      (issue.body && issue.body.toLowerCase().includes(q)) ||
      issue.labels?.some((l) => l.name.toLowerCase().includes(q))
    );
  });

  const activeUpstreamFullName =
    upstreamMeta?.fullName || selectedRepo?.parent?.fullName || selectedRepo?.fullName || '';
  const activeUpstreamBranch =
    upstreamMeta?.defaultBranch || selectedRepo?.parent?.defaultBranch || selectedRepo?.defaultBranch || 'main';
  const hasDistinctUpstream =
    Boolean(activeUpstreamFullName && selectedRepo && activeUpstreamFullName !== selectedRepo.fullName);

  const handleLaunchSolve = async () => {
    if (!selectedRepo) return;
    setSubmitError('');

    let issuePayload = {};
    if (issueInputMode === 'browse') {
      if (!selectedIssue) {
        setSubmitError('Select an issue from the upstream list, or switch to "Paste Issue Description".');
        return;
      }
      issuePayload = {
        issueNumber: selectedIssue.number,
        issueTitle: selectedIssue.title,
        issueBody: selectedIssue.body || selectedIssue.title,
        issueUrl: selectedIssue.url,
      };
    } else {
      if (!manualTitle.trim() && !manualBody.trim()) {
        setSubmitError('Enter an issue title or paste the issue description from GitHub.');
        return;
      }
      const parsedNum = manualIssueNumber.trim() ? parseInt(manualIssueNumber.trim(), 10) : null;
      issuePayload = {
        issueNumber: parsedNum && !Number.isNaN(parsedNum) ? parsedNum : null,
        issueTitle: manualTitle.trim() || manualBody.trim().slice(0, 80),
        issueBody: manualBody.trim() || manualTitle.trim(),
        issueUrl:
          parsedNum && activeUpstreamFullName
            ? `https://github.com/${activeUpstreamFullName}/issues/${parsedNum}`
            : null,
      };
    }

    try {
      setSubmitting(true);
      const data = await createJob(selectedRepo, selectedRepo.defaultBranch || 'main', {
        jobType: 'OSS_SOLVE_ISSUE',
        upstreamFullName: activeUpstreamFullName,
        upstreamDefaultBranch: activeUpstreamBranch,
        targetPrRepo: hasDistinctUpstream ? targetPrRepo : 'fork',
        autoCommentIssue,
        ...issuePayload,
      });
      navigate(`/jobs/${data.jobId}`);
    } catch (err) {
      console.error('Failed to start OSS solve job:', err);
      setSubmitError(err?.response?.data?.error || 'Failed to start open-source contribution job.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleLaunchFind = async () => {
    if (!selectedRepo) return;
    setSubmitError('');

    const presetObj = AUDIT_PRESETS.find((p) => p.id === auditPreset) || AUDIT_PRESETS[0];
    const combinedFocus = customAuditNote.trim()
      ? `${presetObj.prompt}. Extra focus: ${customAuditNote.trim()}`
      : presetObj.prompt;

    try {
      setSubmitting(true);
      const data = await createJob(selectedRepo, selectedRepo.defaultBranch || 'main', {
        jobType: 'OSS_FIND_ISSUE',
        upstreamFullName: activeUpstreamFullName,
        upstreamDefaultBranch: activeUpstreamBranch,
        targetPrRepo: hasDistinctUpstream ? targetPrRepo : 'fork',
        autoCreateIssue,
        auditFocus: combinedFocus,
      });
      navigate(`/jobs/${data.jobId}`);
    } catch (err) {
      console.error('Failed to start OSS find issue job:', err);
      setSubmitError(err?.response?.data?.error || 'Failed to start codebase audit.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="oss-studio">
      {/* Left Rail: Repository Selector */}
      <aside className="oss-rail">
        <div className="oss-rail-header">
          <div className="oss-rail-title-row">
            <span className="studio-eyebrow">01 / WORKSPACE REPO</span>
            <div className="oss-scope-pills">
              <button
                type="button"
                className={`oss-scope-pill ${repoScope === 'forks' ? 'active' : ''}`}
                onClick={() => setRepoScope('forks')}
              >
                <GitFork size={12} /> Forks
              </button>
              <button
                type="button"
                className={`oss-scope-pill ${repoScope === 'all' ? 'active' : ''}`}
                onClick={() => setRepoScope('all')}
              >
                <BookOpen size={12} /> All
              </button>
            </div>
          </div>

          <div className="oss-mini-search">
            <Search size={14} className="oss-mini-search-icon" />
            <input
              type="text"
              placeholder={repoScope === 'forks' ? 'Filter forked repos...' : 'Filter repositories...'}
              value={repoSearch}
              onChange={(e) => setRepoSearch(e.target.value)}
            />
          </div>
        </div>

        <div className="oss-rail-list">
          {loadingRepos ? (
            <div className="oss-rail-state">
              <Loader size={18} className="spinner" />
              <span>Scanning your GitHub {repoScope === 'forks' ? 'forks' : 'repos'}...</span>
            </div>
          ) : repoError ? (
            <div className="oss-rail-state error">{repoError}</div>
          ) : filteredRepos.length === 0 ? (
            <div className="oss-rail-empty">
              <GitFork size={26} />
              <p>
                {repoScope === 'forks'
                  ? 'No forked repositories found on your GitHub account.'
                  : 'No matching repositories found.'}
              </p>
              {repoScope === 'forks' && (
                <button
                  type="button"
                  className="studio-ghost-btn"
                  onClick={() => setRepoScope('all')}
                >
                  Browse all repos instead
                </button>
              )}
            </div>
          ) : (
            filteredRepos.map((repo) => {
              const isSelected = selectedRepo?.id === repo.id || selectedRepo?.fullName === repo.fullName;
              return (
                <button
                  type="button"
                  key={repo.id}
                  className={`oss-repo-card ${isSelected ? 'selected' : ''}`}
                  onClick={() => setSelectedRepo(repo)}
                >
                  <div className="oss-repo-card-top">
                    <span className="oss-repo-name">{repo.name}</span>
                    {repo.isFork && <span className="oss-fork-chip">Fork</span>}
                  </div>
                  {repo.parent?.fullName ? (
                    <div className="oss-repo-upstream">
                      <ArrowUpRight size={12} />
                      <span>{repo.parent.fullName}</span>
                    </div>
                  ) : (
                    <div className="oss-repo-upstream muted">{repo.fullName}</div>
                  )}
                  <div className="oss-repo-foot">
                    {repo.language && (
                      <span className="oss-repo-lang">
                        <span
                          className="lang-dot"
                          style={{ backgroundColor: LANG_COLORS[repo.language] || '#8f887d' }}
                        />
                        {repo.language}
                      </span>
                    )}
                    <span className="oss-repo-meta-item">
                      <CircleDot size={11} />
                      {repo.parent?.openIssuesCount ?? repo.openIssuesCount ?? 0} issues
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Right Main Panel: Contribution Workbench */}
      <section className="oss-workbench">
        {!selectedRepo ? (
          <div className="oss-workbench-empty">
            <GitFork size={32} />
            <h3>Select a forked repository to begin</h3>
            <p>
              Pick any fork from the left rail to pull open issues from the original maintainer&apos;s repository,
              or let the agent audit the codebase to discover new issues you can raise.
            </p>
          </div>
        ) : (
          <>
            {/* Selected Repo & Upstream Banner */}
            <div className="oss-target-banner">
              <div>
                <span className="studio-eyebrow">02 / CONTRIBUTION TARGET</span>
                <div className="oss-target-headline">
                  <span className="oss-target-repo">{selectedRepo.fullName}</span>
                  {hasDistinctUpstream && (
                    <>
                      <span className="oss-target-arrow">→</span>
                      <a
                        href={upstreamMeta?.url || `https://github.com/${activeUpstreamFullName}`}
                        target="_blank"
                        rel="noreferrer"
                        className="oss-upstream-link"
                      >
                        {activeUpstreamFullName} <ExternalLink size={12} />
                      </a>
                    </>
                  )}
                </div>
              </div>
              <div className="oss-branch-pill">
                base: <code>{activeUpstreamBranch}</code>
              </div>
            </div>

            {/* Two-Way Contribution Mode Switcher */}
            <div className="oss-mode-grid">
              <button
                type="button"
                className={`oss-mode-card ${mode === 'solve' ? 'active' : ''}`}
                onClick={() => {
                  setMode('solve');
                  setSubmitError('');
                }}
              >
                <div className="oss-mode-icon">
                  <Wrench size={18} />
                </div>
                <div className="oss-mode-copy">
                  <div className="oss-mode-title">Solve an Issue</div>
                  <div className="oss-mode-desc">
                    Pick an upstream issue or paste one. Agent fixes code, creates a branch, opens a PR &amp; comments on the issue.
                  </div>
                </div>
              </button>

              <button
                type="button"
                className={`oss-mode-card ${mode === 'find' ? 'active' : ''}`}
                onClick={() => {
                  setMode('find');
                  setSubmitError('');
                }}
              >
                <div className="oss-mode-icon">
                  <Radar size={18} />
                </div>
                <div className="oss-mode-copy">
                  <div className="oss-mode-title">Find &amp; Raise an Issue</div>
                  <div className="oss-mode-desc">
                    Audit the repo for real bugs, crashes, or security flaws and raise a detailed GitHub issue on the repo.
                  </div>
                </div>
              </button>
            </div>

            {/* ================= MODE 1: SOLVE ISSUE ================= */}
            {mode === 'solve' ? (
              <div className="oss-panel-body">
                <div className="oss-subtabs">
                  <button
                    type="button"
                    className={`oss-subtab ${issueInputMode === 'browse' ? 'active' : ''}`}
                    onClick={() => setIssueInputMode('browse')}
                  >
                    <CircleDot size={14} /> Upstream Issues ({upstreamIssues.length})
                  </button>
                  <button
                    type="button"
                    className={`oss-subtab ${issueInputMode === 'manual' ? 'active' : ''}`}
                    onClick={() => setIssueInputMode('manual')}
                  >
                    <FileText size={14} /> Paste Issue Description
                  </button>
                  {issueInputMode === 'browse' && (
                    <button
                      type="button"
                      className="oss-refresh-btn"
                      onClick={() => fetchIssuesForRepo(selectedRepo)}
                      disabled={loadingIssues}
                      title="Refresh upstream issues"
                    >
                      <RefreshCw size={13} className={loadingIssues ? 'spinner' : ''} />
                    </button>
                  )}
                </div>

                {issueInputMode === 'browse' ? (
                  <div className="oss-issues-browser">
                    <div className="oss-mini-search">
                      <Search size={14} className="oss-mini-search-icon" />
                      <input
                        type="text"
                        placeholder="Search upstream issues by #number, title, or label..."
                        value={issueSearch}
                        onChange={(e) => setIssueSearch(e.target.value)}
                      />
                    </div>

                    {issuesError && <div className="oss-inline-notice warning">{issuesError}</div>}

                    <div className="oss-issues-list">
                      {loadingIssues ? (
                        <div className="oss-rail-state">
                          <Loader size={18} className="spinner" />
                          <span>Fetching open issues from {activeUpstreamFullName}...</span>
                        </div>
                      ) : filteredIssues.length === 0 ? (
                        <div className="oss-rail-empty">
                          <CircleDot size={24} />
                          <p>
                            {upstreamIssues.length === 0
                              ? `No open issues found in ${activeUpstreamFullName}.`
                              : 'No issues match your filter.'}
                          </p>
                          <div className="oss-empty-actions">
                            <button
                              type="button"
                              className="studio-ghost-btn"
                              onClick={() => setIssueInputMode('manual')}
                            >
                              Paste issue manually
                            </button>
                            <button
                              type="button"
                              className="studio-ghost-btn"
                              onClick={() => setMode('find')}
                            >
                              Or find a new issue to raise
                            </button>
                          </div>
                        </div>
                      ) : (
                        filteredIssues.map((issue) => {
                          const isPicked = selectedIssue?.number === issue.number;
                          return (
                            <div
                              key={issue.id}
                              role="button"
                              tabIndex={0}
                              className={`oss-issue-row ${isPicked ? 'selected' : ''}`}
                              onClick={() => setSelectedIssue(issue)}
                              onKeyDown={(e) => e.key === 'Enter' && setSelectedIssue(issue)}
                            >
                              <div className="oss-issue-row-head">
                                <span className="oss-issue-num">#{issue.number}</span>
                                <span className="oss-issue-title">{issue.title}</span>
                                <a
                                  href={issue.url}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="oss-issue-ext"
                                  onClick={(e) => e.stopPropagation()}
                                  title="Open on GitHub"
                                >
                                  <ExternalLink size={12} />
                                </a>
                              </div>

                              <div className="oss-issue-meta">
                                <span>by {issue.author}</span>
                                <span>&middot;</span>
                                <span>{formatRelative(issue.updatedAt)}</span>
                                {issue.commentsCount > 0 && (
                                  <>
                                    <span>&middot;</span>
                                    <span className="oss-issue-comments">
                                      <MessageSquare size={11} /> {issue.commentsCount}
                                    </span>
                                  </>
                                )}
                                {issue.labels?.slice(0, 3).map((label) => (
                                  <span
                                    key={label.name}
                                    className="oss-label-chip"
                                    style={{
                                      borderColor: `#${label.color}55`,
                                      backgroundColor: `#${label.color}18`,
                                    }}
                                  >
                                    {label.name}
                                  </span>
                                ))}
                              </div>

                              {isPicked && (
                                <div className="oss-issue-preview">
                                  {issue.body
                                    ? issue.body.slice(0, 480) + (issue.body.length > 480 ? '...' : '')
                                    : 'No body description provided on GitHub.'}
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="oss-manual-form">
                    <div className="oss-form-row-2">
                      <label className="oss-field">
                        <span>Issue Title</span>
                        <input
                          type="text"
                          placeholder="e.g., Crash when auth header is missing"
                          value={manualTitle}
                          onChange={(e) => setManualTitle(e.target.value)}
                        />
                      </label>
                      <label className="oss-field narrow">
                        <span>Issue # (optional)</span>
                        <input
                          type="text"
                          placeholder="e.g., 142"
                          value={manualIssueNumber}
                          onChange={(e) => setManualIssueNumber(e.target.value.replace(/[^0-9]/g, ''))}
                        />
                      </label>
                    </div>
                    <label className="oss-field">
                      <span>Copied Issue Description</span>
                      <textarea
                        rows={6}
                        placeholder="Paste the full issue description, stack trace, or reproduction steps copied from the GitHub issue page..."
                        value={manualBody}
                        onChange={(e) => setManualBody(e.target.value)}
                      />
                    </label>
                  </div>
                )}

                {/* Delivery Controls */}
                <div className="oss-controls-strip">
                  {hasDistinctUpstream && (
                    <div className="oss-control-group">
                      <span className="oss-control-label">PR Destination</span>
                      <div className="oss-segmented">
                        <button
                          type="button"
                          className={targetPrRepo === 'upstream' ? 'active' : ''}
                          onClick={() => setTargetPrRepo('upstream')}
                        >
                          Upstream ({activeUpstreamFullName.split('/')[0]})
                        </button>
                        <button
                          type="button"
                          className={targetPrRepo === 'fork' ? 'active' : ''}
                          onClick={() => setTargetPrRepo('fork')}
                        >
                          My Fork (Safe Test)
                        </button>
                      </div>
                    </div>
                  )}

                  <label className="oss-checkbox-toggle">
                    <input
                      type="checkbox"
                      checked={autoCommentIssue}
                      onChange={(e) => setAutoCommentIssue(e.target.checked)}
                    />
                    <span className="oss-checkbox-box">
                      {autoCommentIssue && <Check size={12} />}
                    </span>
                    <span>Post resolution comment on the GitHub issue</span>
                  </label>
                </div>

                {submitError && <div className="oss-inline-notice error">{submitError}</div>}

                <div className="oss-action-footer">
                  <div className="oss-action-summary">
                    {issueInputMode === 'browse' && selectedIssue ? (
                      <>
                        Ready to solve <strong>#{selectedIssue.number}</strong> &amp; open PR on{' '}
                        <code>{targetPrRepo === 'upstream' && hasDistinctUpstream ? activeUpstreamFullName : selectedRepo.fullName}</code>
                      </>
                    ) : issueInputMode === 'manual' && (manualTitle || manualBody) ? (
                      <>Ready to solve pasted issue on a new branch &amp; open PR</>
                    ) : (
                      <>Select an issue above or paste one to begin</>
                    )}
                  </div>
                  <button
                    type="button"
                    className="studio-primary-btn"
                    onClick={handleLaunchSolve}
                    disabled={submitting}
                  >
                    {submitting ? (
                      <>
                        <Loader size={15} className="spinner" /> Launching Agent...
                      </>
                    ) : (
                      <>
                        <GitPullRequest size={15} /> Solve Issue &amp; Create PR
                      </>
                    )}
                  </button>
                </div>
              </div>
            ) : (
              /* ================= MODE 2: FIND & RAISE ISSUE ================= */
              <div className="oss-panel-body">
                <div className="oss-audit-section">
                  <span className="oss-control-label">What should the agent look for?</span>
                  <div className="oss-preset-grid">
                    {AUDIT_PRESETS.map((preset) => (
                      <button
                        type="button"
                        key={preset.id}
                        className={`oss-preset-chip ${auditPreset === preset.id ? 'active' : ''}`}
                        onClick={() => setAuditPreset(preset.id)}
                      >
                        <ShieldAlert size={13} />
                        {preset.label}
                      </button>
                    ))}
                  </div>

                  <label className="oss-field">
                    <span>Optional focus hint or directory to inspect</span>
                    <input
                      type="text"
                      placeholder="e.g., Check src/auth/ for token expiry bugs or missing rate limits..."
                      value={customAuditNote}
                      onChange={(e) => setCustomAuditNote(e.target.value)}
                    />
                  </label>
                </div>

                <div className="oss-controls-strip">
                  {hasDistinctUpstream && (
                    <div className="oss-control-group">
                      <span className="oss-control-label">Raise Issue On</span>
                      <div className="oss-segmented">
                        <button
                          type="button"
                          className={targetPrRepo === 'upstream' ? 'active' : ''}
                          onClick={() => setTargetPrRepo('upstream')}
                        >
                          Upstream ({activeUpstreamFullName.split('/')[0]})
                        </button>
                        <button
                          type="button"
                          className={targetPrRepo === 'fork' ? 'active' : ''}
                          onClick={() => setTargetPrRepo('fork')}
                        >
                          My Fork (Safe Test)
                        </button>
                      </div>
                    </div>
                  )}

                  <label className="oss-checkbox-toggle">
                    <input
                      type="checkbox"
                      checked={autoCreateIssue}
                      onChange={(e) => setAutoCreateIssue(e.target.checked)}
                    />
                    <span className="oss-checkbox-box">
                      {autoCreateIssue && <Check size={12} />}
                    </span>
                    <span>
                      Auto-publish top verified issue to GitHub (unchecked = review &amp; raise with 1 click)
                    </span>
                  </label>
                </div>

                {submitError && <div className="oss-inline-notice error">{submitError}</div>}

                <div className="oss-action-footer">
                  <div className="oss-action-summary">
                    Agent will inspect real files in <code>{selectedRepo.fullName}</code> and report verifiable issues.
                  </div>
                  <button
                    type="button"
                    className="studio-primary-btn"
                    onClick={handleLaunchFind}
                    disabled={submitting}
                  >
                    {submitting ? (
                      <>
                        <Loader size={15} className="spinner" /> Starting Audit...
                      </>
                    ) : (
                      <>
                        <Sparkles size={15} /> Find Issues in Repo
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
