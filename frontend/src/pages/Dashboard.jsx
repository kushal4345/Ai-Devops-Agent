import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Terminal,
  Search,
  BookOpen,
  Lock,
  ArrowRight,
  ArrowLeft,
  LogOut,
  Loader,
  Package,
  GitBranch,
  GitFork,
  GitPullRequest,
  History,
  Radar,
  Wrench,
  ExternalLink,
  RotateCcw,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { getRepositories, getBranches } from '../api/github';
import { createJob, getUserJobs, rerunJob } from '../api/jobs';
import OpenSourceStudio from '../components/OpenSourceStudio';
import './Dashboard.css';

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
  Swift: '#f06449',
  Kotlin: '#a882dd',
};

const RepoSkeleton = () => (
  <>
    {[1, 2, 3, 4, 5].map((i) => (
      <div key={i} className="repo-skeleton">
        <div className="skeleton-line skeleton-icon" />
        <div className="skeleton-text">
          <div className="skeleton-line" />
          <div className="skeleton-line" />
        </div>
      </div>
    ))}
  </>
);

const formatUpdated = (dateStr) => {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  if (mins < 60) return `${Math.max(1, mins)}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days < 30) return `${days}d ago`;
  return new Date(dateStr).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};

const JOB_TYPE_META = {
  CI_FIX: { label: 'CI Fix', icon: Terminal, cls: 'ci' },
  OSS_SOLVE_ISSUE: { label: 'Solve Issue', icon: Wrench, cls: 'oss-solve' },
  OSS_FIND_ISSUE: { label: 'Find Issue', icon: Radar, cls: 'oss-find' },
};

export default function Dashboard() {
  const { logout } = useAuth();
  const navigate = useNavigate();
  const [repos, setRepos] = useState([]);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(true);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(null);
  const [startingJobId, setStartingJobId] = useState(null);
  const [activeTab, setActiveTab] = useState('repos'); // 'repos' | 'opensource' | 'jobs'
  const [ossPreselectedRepo, setOssPreselectedRepo] = useState(null);
  const [branchesByRepo, setBranchesByRepo] = useState({});
  const [selectedBranches, setSelectedBranches] = useState({});
  const [jobs, setJobs] = useState([]);
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [rerunningJobId, setRerunningJobId] = useState(null);

  const scrollContainerRef = useRef(null);
  const searchTimer = useRef(null);
  const observer = useRef(null);

  useEffect(() => {
    clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => {
      setDebouncedSearch(search);
      setPage(1);
      setRepos([]);
      setHasMore(true);
    }, 350);
    return () => clearTimeout(searchTimer.current);
  }, [search]);

  useEffect(() => {
    const fetchRepos = async () => {
      if (page === 1) setLoading(true);
      else setLoadingMore(true);
      setError(null);

      try {
        const data = await getRepositories({ page, search: debouncedSearch });
        setRepos((prev) => (page === 1 ? data : [...prev, ...data]));
        if (data.length < 5) setHasMore(false);
        else setHasMore(true);
      } catch (err) {
        setError('Failed to fetch repositories. Make sure you are connected to the backend.');
        console.error(err);
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    };

    fetchRepos();
  }, [page, debouncedSearch]);

  const lastRepoElementRef = useCallback(
    (node) => {
      if (loading || loadingMore) return;
      if (observer.current) observer.current.disconnect();

      observer.current = new IntersectionObserver(
        (entries) => {
          if (entries[0].isIntersecting && hasMore) {
            setPage((p) => p + 1);
          }
        },
        {
          root: scrollContainerRef.current,
          rootMargin: '0px 0px 80px 0px',
          threshold: 0,
        }
      );

      if (node) observer.current.observe(node);
    },
    [loading, loadingMore, hasMore]
  );

  const handleLoadBranches = async (repo) => {
    if (branchesByRepo[repo.id]) return;
    try {
      const owner = repo.owner || repo.fullName.split('/')[0];
      const data = await getBranches(owner, repo.name);
      setBranchesByRepo((prev) => ({ ...prev, [repo.id]: data }));
    } catch (err) {
      console.error('Failed to fetch branches:', err);
    }
  };

  useEffect(() => {
    if (activeTab !== 'jobs') return;
    const fetchJobs = async () => {
      setLoadingJobs(true);
      try {
        const data = await getUserJobs();
        setJobs(data);
      } catch (err) {
        console.error('Failed to fetch user jobs:', err);
      } finally {
        setLoadingJobs(false);
      }
    };
    fetchJobs();
  }, [activeTab]);

  const handleImport = async (repo) => {
    try {
      setStartingJobId(repo.id);
      const branch = selectedBranches[repo.id] || repo.defaultBranch || 'main';
      const data = await createJob(repo, branch);
      navigate(`/jobs/${data.jobId}`);
    } catch (err) {
      console.error('Failed to start job:', err);
      alert('Failed to start analysis. Please try again.');
    } finally {
      setStartingJobId(null);
    }
  };

  const handleOpenInOss = (repo) => {
    setOssPreselectedRepo(repo);
    setActiveTab('opensource');
  };

  const handleRerunJob = async (e, id) => {
    e.stopPropagation();
    if (rerunningJobId) return;
    setRerunningJobId(id);
    try {
      const data = await rerunJob(id);
      navigate(`/jobs/${data.jobId}`);
    } catch (err) {
      console.error('Failed to re-run job:', err);
      alert(err?.response?.data?.error || 'Failed to re-run pipeline. Please try again.');
    } finally {
      setRerunningJobId(null);
    }
  };

  const headerCopy = {
    repos: {
      eyebrow: 'WORKBENCH / REPOSITORIES',
      title: 'Connected Repositories',
      subtitle:
        'Run autonomous CI diagnostics on any branch, or jump straight into Open Source Studio on any forked repository.',
    },
    opensource: {
      eyebrow: 'WORKBENCH / OPEN SOURCE STUDIO',
      title: 'Open Source Contributions',
      subtitle:
        'Solve open issues from upstream maintainers with an automated branch, PR, and issue comment — or audit a repo to discover and raise new issues.',
    },
    jobs: {
      eyebrow: 'WORKBENCH / EXECUTION LOG',
      title: 'Pipeline & Contribution History',
      subtitle:
        'Review your CI test repairs, open-source Pull Requests, posted issue comments, and discovered issue reports.',
    },
  }[activeTab];

  return (
    <div className="dashboard-wrapper">
      {/* Studio Top Bar */}
      <nav className="dash-nav">
        <div className="dash-nav-left">
          <button className="dash-back-btn" onClick={() => navigate('/')} title="Back to Home">
            <ArrowLeft size={16} />
          </button>
          <div className="dash-nav-brand">
            <span className="dash-brand-mark">
              <Terminal size={14} />
            </span>
            <span className="dash-brand-name">AutoOps</span>
            <span className="dash-brand-divider">/</span>
            <span className="dash-brand-section">Studio</span>
          </div>
        </div>

        <div className="dash-nav-center">
          <div className="dash-tabs" role="tablist">
            <button
              role="tab"
              aria-selected={activeTab === 'repos'}
              className={`dash-tab-btn ${activeTab === 'repos' ? 'active' : ''}`}
              onClick={() => setActiveTab('repos')}
            >
              <BookOpen size={14} /> Repositories
            </button>
            <button
              role="tab"
              aria-selected={activeTab === 'opensource'}
              className={`dash-tab-btn ${activeTab === 'opensource' ? 'active' : ''}`}
              onClick={() => setActiveTab('opensource')}
            >
              <GitFork size={14} /> Open Source
              <span className="dash-tab-tag">New</span>
            </button>
            <button
              role="tab"
              aria-selected={activeTab === 'jobs'}
              className={`dash-tab-btn ${activeTab === 'jobs' ? 'active' : ''}`}
              onClick={() => setActiveTab('jobs')}
            >
              <History size={14} /> Activity
            </button>
          </div>
        </div>

        <div className="dash-nav-right">
          <button className="dash-logout-btn" onClick={logout}>
            <LogOut size={14} />
            <span>Sign out</span>
          </button>
        </div>
      </nav>

      {/* Main Content */}
      <main className={`dash-main ${activeTab === 'opensource' ? 'wide' : ''}`}>
        <header className="dash-page-header">
          <span className="studio-eyebrow">{headerCopy.eyebrow}</span>
          <h1 className="dash-page-title">{headerCopy.title}</h1>
          <p className="dash-page-subtitle">{headerCopy.subtitle}</p>
        </header>

        {activeTab === 'opensource' ? (
          <OpenSourceStudio initialRepo={ossPreselectedRepo} />
        ) : activeTab === 'jobs' ? (
          <div className="repo-list-outer">
            <div className="repo-list">
              {loadingJobs ? (
                <RepoSkeleton />
              ) : jobs.length === 0 ? (
                <div className="repo-empty">
                  <History size={34} className="repo-empty-icon" />
                  <p>No jobs recorded yet. Start a CI fix or open-source contribution to see runs here.</p>
                </div>
              ) : (
                jobs.map((job) => {
                  const meta = JOB_TYPE_META[job.jobType] || JOB_TYPE_META.CI_FIX;
                  const TypeIcon = meta.icon;
                  return (
                    <div key={job.id} className="repo-item" onClick={() => navigate(`/jobs/${job.id}`)}>
                      <div className="repo-item-left">
                        <div className={`repo-item-icon-wrap ${meta.cls}`}>
                          <TypeIcon size={16} />
                        </div>
                        <div className="repo-item-info">
                          <div className="repo-item-name-row">
                            <span className="repo-item-name">
                              {job.upstreamFullName || job.repository?.fullName || 'Repository'}
                            </span>
                            <span className={`job-type-chip ${meta.cls}`}>{meta.label}</span>
                            {job.issueNumber && (
                              <span className="job-issue-chip">#{job.issueNumber}</span>
                            )}
                          </div>
                          <div className="repo-item-desc">
                            {job.issueTitle
                              ? job.issueTitle
                              : `Branch: ${job.branch} · Started ${formatUpdated(job.createdAt)}`}
                          </div>
                        </div>
                      </div>

                      <div className="repo-item-right">
                        {job.prUrl && (
                          <a
                            href={job.prUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="job-pr-link"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <GitPullRequest size={13} /> PR #{job.prNumber || ''} <ExternalLink size={11} />
                          </a>
                        )}
                        <span className={`job-status-pill ${job.status.toLowerCase()}`}>
                          {job.status}
                        </span>
                        <button
                          type="button"
                          className="studio-ghost-btn"
                          onClick={(e) => handleRerunJob(e, job.id)}
                          disabled={rerunningJobId === job.id}
                          title="Re-run this pipeline"
                        >
                          {rerunningJobId === job.id ? (
                            <>
                              <Loader size={13} className="spinner" /> Re-running...
                            </>
                          ) : (
                            <>
                              <RotateCcw size={13} /> Re-run
                            </>
                          )}
                        </button>
                        <button
                          className="studio-ghost-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            navigate(`/jobs/${job.id}`);
                          }}
                        >
                          Inspect <ArrowRight size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        ) : (
          <>
            {/* Search & Quick OSS Callout */}
            <div className="repo-toolbar">
              <div className="repo-search-wrapper">
                <Search className="repo-search-icon" size={15} />
                <input
                  type="text"
                  className="repo-search-input"
                  placeholder="Filter repositories by name or description..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>

              <button
                type="button"
                className="oss-shortcut-btn"
                onClick={() => setActiveTab('opensource')}
              >
                <GitFork size={14} /> Open Source Studio <ArrowRight size={14} />
              </button>
            </div>

            {/* Scrollable repo list */}
            <div className="repo-list-outer">
              <div className="repo-list" ref={scrollContainerRef}>
                {loading ? (
                  <RepoSkeleton />
                ) : error ? (
                  <div className="repo-error">{error}</div>
                ) : repos.length === 0 ? (
                  <div className="repo-empty">
                    <Package size={36} className="repo-empty-icon" />
                    <p>No repositories found{search ? ` for "${search}"` : ''}.</p>
                  </div>
                ) : (
                  <>
                    {repos.map((repo, index) => {
                      const isLast = index === repos.length - 1;
                      return (
                        <div
                          key={repo.id}
                          className="repo-item"
                          ref={isLast ? lastRepoElementRef : null}
                        >
                          <div className="repo-item-left">
                            <div className={`repo-item-icon-wrap ${repo.isFork ? 'fork' : ''}`}>
                              {repo.isFork ? (
                                <GitFork size={16} />
                              ) : repo.private ? (
                                <Lock size={15} />
                              ) : (
                                <BookOpen size={15} />
                              )}
                            </div>
                            <div className="repo-item-info">
                              <div className="repo-item-name-row">
                                <div className="repo-item-name">
                                  <span className="repo-owner">{repo.fullName.split('/')[0]}/</span>
                                  <span>{repo.fullName.split('/')[1]}</span>
                                </div>
                                {repo.isFork && <span className="oss-fork-chip">Fork</span>}
                              </div>
                              <div className="repo-item-desc">
                                {repo.description || 'No description provided'}
                              </div>
                            </div>
                          </div>

                          <div className="repo-item-right">
                            <div className="repo-meta">
                              {repo.language && (
                                <span className="repo-lang">
                                  <span
                                    className="lang-dot"
                                    style={{ backgroundColor: LANG_COLORS[repo.language] || '#8f887d' }}
                                  />
                                  {repo.language}
                                </span>
                              )}
                              <span className="repo-updated">{formatUpdated(repo.updatedAt)}</span>
                              <span className={`repo-badge ${repo.private ? 'private' : 'public'}`}>
                                {repo.private ? 'Private' : 'Public'}
                              </span>
                            </div>

                            <div className="branch-select-wrap">
                              <GitBranch size={12} />
                              <select
                                className="branch-select"
                                value={selectedBranches[repo.id] || repo.defaultBranch || 'main'}
                                onFocus={() => handleLoadBranches(repo)}
                                onChange={(e) =>
                                  setSelectedBranches((prev) => ({
                                    ...prev,
                                    [repo.id]: e.target.value,
                                  }))
                                }
                                aria-label={`Select branch for ${repo.fullName}`}
                              >
                                {(branchesByRepo[repo.id] || [{ name: repo.defaultBranch || 'main' }]).map(
                                  (b) => (
                                    <option key={b.name} value={b.name}>
                                      {b.name}
                                    </option>
                                  )
                                )}
                              </select>
                            </div>

                            {repo.isFork && (
                              <button
                                type="button"
                                className="studio-ghost-btn contribute"
                                onClick={() => handleOpenInOss(repo)}
                                title="Solve or raise an upstream issue for this fork"
                              >
                                <GitFork size={13} /> Contribute
                              </button>
                            )}

                            <button
                              className="repo-import-btn"
                              onClick={() => handleImport(repo)}
                              disabled={startingJobId === repo.id}
                            >
                              {startingJobId === repo.id ? (
                                <>
                                  <Loader size={13} className="spinner" /> Starting...
                                </>
                              ) : (
                                <>
                                  Analyze <ArrowRight size={13} />
                                </>
                              )}
                            </button>
                          </div>
                        </div>
                      );
                    })}

                    {loadingMore && (
                      <div className="load-more-wrapper">
                        <div className="load-more-spinner">
                          <Loader size={16} className="spinner" />
                          <span>Loading more repositories...</span>
                        </div>
                      </div>
                    )}

                    {!hasMore && repos.length > 0 && (
                      <div className="repo-end-message">
                        End of list &mdash; {repos.length} repositories loaded
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
