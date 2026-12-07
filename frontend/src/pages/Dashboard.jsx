import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Activity, Search, BookOpen, Lock, ArrowRight, ArrowLeft, LogOut, Loader, Package, GitBranch, History } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { getRepositories, getBranches } from '../api/github';
import { createJob, getUserJobs } from '../api/jobs';
import './Dashboard.css';

const LANG_COLORS = {
  JavaScript: '#f1e05a',
  TypeScript: '#3178c6',
  Python:     '#3572A5',
  Go:         '#00ADD8',
  Rust:       '#dea584',
  Java:       '#b07219',
  Ruby:       '#701516',
  PHP:        '#4F5D95',
  'C++':      '#f34b7d',
  'C#':       '#178600',
  Swift:      '#F05138',
  Kotlin:     '#A97BFF',
};

const RepoSkeleton = () => (
  <>
    {[1, 2, 3, 4, 5].map(i => (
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
  const mins  = Math.floor(diff / 60000);
  const hours = Math.floor(mins / 60);
  const days  = Math.floor(hours / 24);
  if (mins  < 60) return `${mins}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days  < 30) return `${days}d ago`;
  return new Date(dateStr).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};

export default function Dashboard() {
  const { logout } = useAuth();
  const navigate = useNavigate();
  const [repos, setRepos]               = useState([]);
  const [search, setSearch]             = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [page, setPage]                 = useState(1);
  const [hasMore, setHasMore]           = useState(true);
  const [loading, setLoading]           = useState(true);
  const [loadingMore, setLoadingMore]   = useState(false);
  const [error, setError]               = useState(null);
  const [startingJobId, setStartingJobId] = useState(null);
  const [activeTab, setActiveTab]       = useState('repos'); // 'repos' | 'jobs'
  const [branchesByRepo, setBranchesByRepo] = useState({});
  const [selectedBranches, setSelectedBranches] = useState({});
  const [jobs, setJobs]                 = useState([]);
  const [loadingJobs, setLoadingJobs]   = useState(false);

  // Ref for the scrollable container — the IntersectionObserver watches inside this
  const scrollContainerRef = useRef(null);
  const searchTimer         = useRef(null);
  const observer            = useRef(null);

  // Debounce search input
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

  // Fetch repos whenever page or debounced search changes
  useEffect(() => {
    const fetchRepos = async () => {
      if (page === 1) setLoading(true);
      else setLoadingMore(true);
      setError(null);

      try {
        const data = await getRepositories({ page, search: debouncedSearch });
        setRepos(prev => page === 1 ? data : [...prev, ...data]);
        // Backend sends 5 per page; fewer means we're at the end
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

  // Attach IntersectionObserver to the last repo card, rooted to the scroll container
  const lastRepoElementRef = useCallback(node => {
    if (loading || loadingMore) return;
    if (observer.current) observer.current.disconnect();

    observer.current = new IntersectionObserver(
      entries => {
        if (entries[0].isIntersecting && hasMore) {
          setPage(p => p + 1);
        }
      },
      {
        root:       scrollContainerRef.current, // watch INSIDE the scroll box
        rootMargin: '0px 0px 80px 0px',         // fire 80px before the bottom
        threshold:  0,
      }
    );

    if (node) observer.current.observe(node);
  }, [loading, loadingMore, hasMore]);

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

  return (
    <div className="dashboard-wrapper">
      {/* Sticky Navbar */}
      <nav className="dash-nav">
        {/* Back arrow — left side */}
        <button className="dash-back-btn" onClick={() => navigate('/')} title="Back to Home">
          <ArrowLeft size={18} />
        </button>

        <div className="dash-nav-brand">
          <div className="dash-brand-icon-box">
            <Activity className="dash-nav-logo" size={18} />
          </div>
          <span>AutoOps <span className="brand-accent">AI</span></span>
        </div>

        <div className="dash-nav-right">
          <button className="dash-logout-btn" onClick={logout}>
            <LogOut size={15} />
            Logout
          </button>
        </div>
      </nav>

      {/* Main Content */}
      <main className="dash-main">
        <div className="dash-page-header">
          <h1 className="dash-page-title">
            {activeTab === 'repos' ? 'Select a Repository' : 'Recent Analysis Jobs'}
          </h1>
          <p className="dash-page-subtitle">
            {activeTab === 'repos'
              ? 'Choose a GitHub repository and branch to analyze. The AI agent will diagnose failures and generate fixes.'
              : 'Track your past and currently running AutoOps AI analysis jobs.'}
          </p>
        </div>

        <div className="dash-tabs">
          <button
            className={`dash-tab-btn ${activeTab === 'repos' ? 'active' : ''}`}
            onClick={() => setActiveTab('repos')}
          >
            <BookOpen size={15} /> Repositories
          </button>
          <button
            className={`dash-tab-btn ${activeTab === 'jobs' ? 'active' : ''}`}
            onClick={() => setActiveTab('jobs')}
          >
            <History size={15} /> Recent Jobs
          </button>
        </div>

        {activeTab === 'jobs' ? (
          <div className="repo-list-outer">
            <div className="repo-list">
              {loadingJobs ? (
                <RepoSkeleton />
              ) : jobs.length === 0 ? (
                <div className="repo-empty">
                  <History size={40} className="repo-empty-icon" />
                  <p>No analysis jobs yet. Select a repository to get started.</p>
                </div>
              ) : (
                jobs.map((job) => (
                  <div key={job.id} className="repo-item">
                    <div className="repo-item-left">
                      <div className="repo-item-icon-wrap">
                        <GitBranch size={16} />
                      </div>
                      <div className="repo-item-info">
                        <div className="repo-item-name">
                          <span>{job.repository?.fullName || 'Repository'}</span>
                        </div>
                        <div className="repo-item-desc">
                          Branch: {job.branch} &bull; Created {formatUpdated(job.createdAt)}
                        </div>
                      </div>
                    </div>

                    <div className="repo-item-right">
                      <span className={`job-status-pill ${job.status.toLowerCase()}`}>
                        {job.status}
                      </span>
                      <button
                        className="repo-import-btn"
                        onClick={() => navigate(`/jobs/${job.id}`)}
                      >
                        View <ArrowRight size={14} />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : (
          <>
            {/* Search Bar */}
            <div className="repo-search-wrapper">
          <Search className="repo-search-icon" size={16} />
          <input
            type="text"
            className="repo-search-input"
            placeholder="Search repositories..."
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </div>

        {/* Fixed-height scrollable repo list */}
        <div className="repo-list-outer">
          <div className="repo-list" ref={scrollContainerRef}>
            {loading ? (
              <RepoSkeleton />
            ) : error ? (
              <div className="repo-error">{error}</div>
            ) : repos.length === 0 ? (
              <div className="repo-empty">
                <Package size={40} className="repo-empty-icon" />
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
                        <div className="repo-item-icon-wrap">
                          {repo.private ? <Lock size={16} /> : <BookOpen size={16} />}
                        </div>
                        <div className="repo-item-info">
                          <div className="repo-item-name">
                            <span className="repo-owner">{repo.fullName.split('/')[0]}/</span>
                            <span>{repo.fullName.split('/')[1]}</span>
                          </div>
                          <div className="repo-item-desc">{repo.description || 'No description provided'}</div>
                        </div>
                      </div>

                      <div className="repo-item-right">
                        <div className="repo-meta">
                          {repo.language && (
                            <span className="repo-lang">
                              <span
                                className="lang-dot"
                                style={{ backgroundColor: LANG_COLORS[repo.language] || '#888' }}
                              />
                              {repo.language}
                            </span>
                          )}
                          <span>{formatUpdated(repo.updatedAt)}</span>
                          <span className={`repo-badge ${repo.private ? 'private' : 'public'}`}>
                            {repo.private ? 'Private' : 'Public'}
                          </span>
                        </div>

                        <div className="branch-select-wrap">
                          <GitBranch size={13} />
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
                            {(branchesByRepo[repo.id] || [{ name: repo.defaultBranch || 'main' }]).map((b) => (
                              <option key={b.name} value={b.name}>
                                {b.name}
                              </option>
                            ))}
                          </select>
                        </div>

                        <button
                          className="repo-import-btn"
                          onClick={() => handleImport(repo)}
                          disabled={startingJobId === repo.id}
                        >
                          {startingJobId === repo.id ? (
                            <><Loader size={14} className="spinner" /> Starting...</>
                          ) : (
                            <>Analyze <ArrowRight size={14} /></>
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })}

                {/* Spinner at the bottom while loading next page */}
                {loadingMore && (
                  <div className="load-more-wrapper">
                    <div className="load-more-spinner">
                      <Loader size={18} className="spinner" />
                      <span>Loading more...</span>
                    </div>
                  </div>
                )}

                {/* End of list message */}
                {!hasMore && repos.length > 0 && (
                  <div className="repo-end-message">
                    All repositories loaded &mdash; {repos.length} total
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
