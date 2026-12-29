import React, { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { getJobStatus, createJob, rerunJob, approveJobPR, rejectJobPR, publishUpstreamPR } from '../api/jobs';
import { createGitHubIssue } from '../api/github';
import {
  Terminal,
  ArrowLeft,
  CheckCircle,
  XCircle,
  Loader2,
  GitBranch,
  GitPullRequest,
  FileCode2,
  FlaskConical,
  MessageSquare,
  ExternalLink,
  CircleDot,
  Wrench,
  Radar,
  Send,
  Pencil,
  Check,
  AlertTriangle,
  RotateCcw,
  ShieldCheck,
  Ban,
} from 'lucide-react';
import './JobTracker.css';

const STAGES = ['QUEUED', 'CLONING', 'ANALYZING', 'TESTING', 'FIXING', 'VERIFYING', 'CI_RUNNING', 'SUCCESS'];
const FIND_STAGES = ['QUEUED', 'CLONING', 'ANALYZING', 'TESTING', 'FIXING', 'VERIFYING', 'SUCCESS'];

const STAGE_LABELS = {
  CI_FIX: {
    QUEUED: 'Queued',
    CLONING: 'Cloning',
    ANALYZING: 'Setup',
    TESTING: 'Testing',
    FIXING: 'AI Fixing',
    VERIFYING: 'Push & PR',
    CI_RUNNING: 'CI Watch',
    SUCCESS: 'Done',
  },
  OSS_SOLVE_ISSUE: {
    QUEUED: 'Queued',
    CLONING: 'Cloning',
    ANALYZING: 'Setup',
    TESTING: 'Baseline',
    FIXING: 'Solving',
    VERIFYING: 'PR & Comment',
    CI_RUNNING: 'CI Watch',
    SUCCESS: 'Done',
  },
  OSS_FIND_ISSUE: {
    QUEUED: 'Queued',
    CLONING: 'Cloning',
    ANALYZING: 'Setup',
    TESTING: 'Baseline',
    FIXING: 'Auditing',
    VERIFYING: 'Publishing',
    SUCCESS: 'Done',
  },
};

export default function JobTracker() {
  const { jobId } = useParams();
  const navigate = useNavigate();
  const [job, setJob] = useState(null);
  const [error, setError] = useState('');
  const [raisingIdx, setRaisingIdx] = useState(null);
  const [solvingIdx, setSolvingIdx] = useState(null);
  const [editingIdx, setEditingIdx] = useState(null);
  const [editDrafts, setEditDrafts] = useState({});
  const [issueActionError, setIssueActionError] = useState('');
  const [raiseTargetOverride, setRaiseTargetOverride] = useState(null); // 'upstream' | 'fork'
  const [rerunning, setRerunning] = useState(false);
  const [rerunError, setRerunError] = useState('');
  const [publishingUpstream, setPublishingUpstream] = useState(false);
  const [publishUpstreamError, setPublishUpstreamError] = useState('');
  const [approvingPR, setApprovingPR] = useState(false);
  const [rejectingPR, setRejectingPR] = useState(false);
  const [prDecisionError, setPrDecisionError] = useState('');
  const [prDraftTitle, setPrDraftTitle] = useState('');
  const [prDraftBody, setPrDraftBody] = useState('');
  const [prDraftInitializedForJob, setPrDraftInitializedForJob] = useState(null);
  const [showFullDiff, setShowFullDiff] = useState(true);
  const terminalRef = useRef(null);

  // Reset local state cleanly when navigating to a new job (e.g. after clicking Re-run Pipeline)
  useEffect(() => {
    setJob(null);
    setError('');
    setRerunError('');
    setIssueActionError('');
    setEditingIdx(null);
    setEditDrafts({});
    setRaiseTargetOverride(null);
    setPrDecisionError('');
    setPrDraftTitle('');
    setPrDraftBody('');
    setPrDraftInitializedForJob(null);
  }, [jobId]);

  const activeJobStatus = job && job.id === jobId ? job.status : null;

  // Poll for job updates every 2 seconds until terminal state
  useEffect(() => {
    let active = true;
    const fetchJob = async () => {
      try {
        const data = await getJobStatus(jobId);
        if (active) setJob(data);
      } catch {
        if (active) setError('Failed to fetch job status.');
      }
    };

    fetchJob();
    const interval = setInterval(() => {
      if (activeJobStatus !== 'SUCCESS' && activeJobStatus !== 'FAILED' && activeJobStatus !== 'CANCELLED') {
        fetchJob();
      }
    }, 2000);

    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [jobId, activeJobStatus]);

  // Initialize editable PR title/body once when a pending HITL approval draft loads
  useEffect(() => {
    if (job?.id === jobId && job?.prApprovalDraft && prDraftInitializedForJob !== jobId) {
      setPrDraftTitle(job.prApprovalDraft.title || '');
      setPrDraftBody(job.prApprovalDraft.body || '');
      setPrDraftInitializedForJob(jobId);
    }
  }, [job?.id, job?.prApprovalDraft, jobId, prDraftInitializedForJob]);

  // Auto-scroll terminal to bottom
  useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.scrollTop = terminalRef.current.scrollHeight;
    }
  }, [job?.logs?.length, job?.status]);

  const handleStartEdit = (idx, issue) => {
    setEditingIdx(idx);
    setEditDrafts((prev) => ({
      ...prev,
      [idx]: prev[idx] || { title: issue.title, body: issue.body },
    }));
  };

  const handleRaiseDiscoveredIssue = async (idx, issue) => {
    if (!job) return;
    setIssueActionError('');
    setRaisingIdx(idx);

    const draft = editDrafts[idx] || { title: issue.title, body: issue.body };
    const effectiveTarget = raiseTargetOverride || job.targetPrRepo || 'upstream';
    const hasUpstream = Boolean(job.upstreamFullName && job.upstreamFullName !== job.repository?.fullName);
    const targetFullName =
      effectiveTarget === 'upstream' && hasUpstream ? job.upstreamFullName : job.repository?.fullName;
    const [owner, repoName] = targetFullName.split('/');

    try {
      const created = await createGitHubIssue(owner, repoName, {
        title: draft.title,
        body: draft.body,
        labels: issue.labels,
        jobId: job.id,
        issueIndex: idx,
      });

      setJob((prev) => {
        if (!prev) return prev;
        const updatedList = (prev.discoveredIssues || []).map((item, i) =>
          i === idx
            ? {
                ...item,
                title: draft.title,
                body: draft.body,
                raisedUrl: created.url,
                raisedNumber: created.number,
                raisedRepo: targetFullName,
              }
            : item
        );
        return {
          ...prev,
          discoveredIssues: updatedList,
          issueUrl: prev.issueUrl || created.url,
          issueNumber: prev.issueNumber || created.number,
        };
      });
      setEditingIdx(null);
    } catch (err) {
      setIssueActionError(err?.response?.data?.error || 'Failed to raise issue on GitHub.');
    } finally {
      setRaisingIdx(null);
    }
  };

  const handleSolveDiscoveredIssue = async (idx, issue) => {
    if (!job?.repository) return;
    setIssueActionError('');
    setSolvingIdx(idx);

    const draft = editDrafts[idx] || { title: issue.title, body: issue.body };
    try {
      const data = await createJob(job.repository, job.branch || job.repository.defaultBranch || 'main', {
        jobType: 'OSS_SOLVE_ISSUE',
        upstreamFullName: job.upstreamFullName || job.repository.fullName,
        upstreamDefaultBranch: job.upstreamDefaultBranch || job.branch || 'main',
        targetPrRepo: job.targetPrRepo || 'upstream',
        autoCommentIssue: Boolean(issue.raisedNumber),
        issueNumber: issue.raisedNumber || null,
        issueTitle: draft.title,
        issueBody: draft.body,
        issueUrl: issue.raisedUrl || null,
      });
      navigate(`/jobs/${data.jobId}`);
    } catch (err) {
      setIssueActionError(err?.response?.data?.error || 'Failed to start solver job for this issue.');
    } finally {
      setSolvingIdx(null);
    }
  };

  const handleRerunPipeline = async () => {
    if (!job || rerunning) return;
    setRerunError('');
    setRerunning(true);
    try {
      const data = await rerunJob(job.id);
      navigate(`/jobs/${data.jobId}`);
    } catch (err) {
      setRerunError(err?.response?.data?.error || 'Failed to re-run pipeline. Please try again.');
    } finally {
      setRerunning(false);
    }
  };

  const handleApprovePR = async (allowWithoutActions = false) => {
    if (!job || approvingPR || rejectingPR) return;
    setPrDecisionError('');
    setApprovingPR(true);
    try {
      const data = await approveJobPR(job.id, {
        title: prDraftTitle,
        body: prDraftBody,
        allowWithoutActions,
      });
      setJob((prev) =>
        prev
          ? {
              ...prev,
              status: data.status || 'CI_RUNNING',
              prUrl: data.prUrl || prev.prUrl,
              prNumber: data.prNumber || prev.prNumber,
              prApprovalDraft: null,
              awaitingApproval: false,
            }
          : prev
      );
    } catch (err) {
      setPrDecisionError(err?.response?.data?.error || 'Failed to create Pull Request.');
    } finally {
      setApprovingPR(false);
    }
  };

  const handleRejectPR = async () => {
    if (!job || approvingPR || rejectingPR) return;
    setPrDecisionError('');
    setRejectingPR(true);
    try {
      await rejectJobPR(job.id);
      setJob((prev) =>
        prev
          ? {
              ...prev,
              status: 'CANCELLED',
              prApprovalDraft: null,
              awaitingApproval: false,
            }
          : prev
      );
    } catch (err) {
      setPrDecisionError(err?.response?.data?.error || 'Failed to cancel PR creation.');
    } finally {
      setRejectingPR(false);
    }
  };

  const handlePublishUpstream = async (postIssueComment = true) => {
    if (!job || publishingUpstream) return;
    setPublishUpstreamError('');
    setPublishingUpstream(true);
    try {
      const data = await publishUpstreamPR(job.id, { postIssueComment });
      setJob((prev) =>
        prev
          ? {
              ...prev,
              prUrl: data.prUrl || prev.prUrl,
              prNumber: data.prNumber || prev.prNumber,
              issueCommentUrl: data.issueCommentUrl || prev.issueCommentUrl,
              upstreamDraft: null,
            }
          : prev
      );
    } catch (err) {
      setPublishUpstreamError(err?.response?.data?.error || 'Failed to publish upstream PR.');
    } finally {
      setPublishingUpstream(false);
    }
  };

  if (error) return <div className="job-error">{error}</div>;
  if (!job || job.id !== jobId) {
    return (
      <div className="job-loading">
        <Loader2 className="spinner" size={26} /> Loading pipeline...
      </div>
    );
  }

  const jobType = job.jobType || 'CI_FIX';
  const isOssSolve = jobType === 'OSS_SOLVE_ISSUE';
  const isOssFind = jobType === 'OSS_FIND_ISSUE';
  const isFailed = job.status === 'FAILED' || job.status === 'CANCELLED';
  const activeStages = isOssFind ? FIND_STAGES : STAGES;
  const currentStageIndex = activeStages.indexOf(job.status);
  const isTerminal = job.status === 'SUCCESS' || isFailed;
  const logs = Array.isArray(job.logs) ? job.logs : [];
  const attempts = Array.isArray(job.jobAttempts) ? job.jobAttempts : [];
  const ciRuns = Array.isArray(job.ciRuns) ? job.ciRuns : [];
  const discoveredIssues = Array.isArray(job.discoveredIssues) ? job.discoveredIssues : [];
  const labels = STAGE_LABELS[jobType] || STAGE_LABELS.CI_FIX;

  const hasDistinctUpstream = Boolean(
    job.upstreamFullName && job.repository?.fullName && job.upstreamFullName !== job.repository.fullName
  );
  const activeRaiseTarget = raiseTargetOverride || job.targetPrRepo || 'upstream';

  const headerTitle = isOssSolve
    ? 'Open Source Issue Solver'
    : isOssFind
      ? 'Open Source Issue Discovery'
      : 'CI Analysis & Repair Pipeline';

  return (
    <div className="tracker-wrapper">
      <nav className="tracker-nav">
        <button className="back-btn" onClick={() => navigate('/dashboard')}>
          <ArrowLeft size={16} /> Back to Studio
        </button>

        <div className="tracker-brand">
          <span className="tracker-brand-mark">
            <Terminal size={13} />
          </span>
          <span>AutoOps</span>
          <span className="tracker-brand-sep">/</span>
          <span className="tracker-brand-sub">Run</span>
        </div>

        <div className="repo-info">
          <GitBranch size={14} />
          <span>
            {job.repository?.fullName || 'Repository'} <code>{job.branch}</code>
          </span>
        </div>
      </nav>

      <main className="tracker-main">
        {/* Header */}
        <header className="tracker-header">
          <div className="tracker-header-top">
            <div>
              <span className="tracker-eyebrow">
                {isOssSolve ? (
                  <>
                    <Wrench size={12} /> OSS SOLVE &amp; PR
                  </>
                ) : isOssFind ? (
                  <>
                    <Radar size={12} /> OSS ISSUE AUDIT
                  </>
                ) : (
                  <>
                    <Terminal size={12} /> CI AUTONOMOUS FIX
                  </>
                )}
              </span>
              <h1>{headerTitle}</h1>
            </div>
            <div className="tracker-header-actions">
              <button
                type="button"
                className={`rerun-btn ${isFailed ? 'primary' : ''}`}
                onClick={handleRerunPipeline}
                disabled={rerunning}
                title="Re-run this exact pipeline configuration as a fresh run"
              >
                {rerunning ? (
                  <>
                    <Loader2 size={14} className="spinner" /> Re-running...
                  </>
                ) : (
                  <>
                    <RotateCcw size={14} /> Re-run Pipeline
                  </>
                )}
              </button>
              <span className={`tracker-status-pill ${job.awaitingApproval ? 'awaiting' : job.status.toLowerCase()}`}>
                {job.awaitingApproval ? 'AWAITING PR APPROVAL' : job.status}
              </span>
            </div>
          </div>

          {rerunError && (
            <div className="rerun-error">
              <AlertTriangle size={14} /> {rerunError}
            </div>
          )}

          <div className="tracker-meta-strip">
            <span>
              Job <code>{jobId.slice(0, 8)}</code>
            </span>
            <span>&middot;</span>
            <span>
              Attempts <strong>{job.attemptCount || attempts.length || 0}</strong>
            </span>
            {hasDistinctUpstream && (
              <>
                <span>&middot;</span>
                <span>
                  Upstream <code>{job.upstreamFullName}</code>
                </span>
              </>
            )}
            {job.issueNumber && (
              <>
                <span>&middot;</span>
                <span>
                  Issue <strong>#{job.issueNumber}</strong>
                </span>
              </>
            )}
          </div>
        </header>

        {/* Pipeline Stepper */}
        <div className="stepper-container">
          {activeStages.map((stage, index) => {
            let stateClass = 'pending';
            let label = labels[stage] || stage;

            if (job.status === 'SUCCESS') {
              stateClass = 'completed';
            } else if (isFailed) {
              if (index === activeStages.length - 1) {
                stateClass = 'failed';
                label = job.status;
              } else if (currentStageIndex !== -1 && index < currentStageIndex) {
                stateClass = 'completed';
              }
            } else if (job.status === stage) {
              stateClass = 'active';
            } else if (currentStageIndex !== -1 && index < currentStageIndex) {
              stateClass = 'completed';
            }

            return (
              <div key={stage} className={`step ${stateClass}`}>
                <div className="step-icon">
                  {stateClass === 'completed' ? (
                    <CheckCircle size={16} />
                  ) : stateClass === 'failed' ? (
                    <XCircle size={16} />
                  ) : stateClass === 'active' && stage === 'VERIFYING' && job.awaitingApproval ? (
                    <ShieldCheck size={16} />
                  ) : stateClass === 'active' ? (
                    <Loader2 size={16} className="spinner" />
                  ) : (
                    <div className="dot" />
                  )}
                </div>
                <div className="step-label">
                  {stage === 'VERIFYING' && job.awaitingApproval ? 'Approve PR' : label}
                </div>
                {index < activeStages.length - 1 && <div className="step-connector" />}
              </div>
            );
          })}
        </div>

        {/* Human-in-the-Loop PR Permission Gate */}
        {job.prApprovalDraft && (
          <section className="hitl-approval-card">
            <div className="hitl-approval-header">
              <div>
                <span className="tracker-eyebrow">
                  <ShieldCheck size={12} /> HUMAN-IN-THE-LOOP APPROVAL REQUIRED
                </span>
                <h2>Bug Resolved — Approve Pull Request Creation?</h2>
                <p className="hitl-approval-sub">
                  Verified fix pushed to branch <code>{job.prApprovalDraft.head}</code> on{' '}
                  <code>{job.prApprovalDraft.forkFullName}</code> (target base:{' '}
                  <code>{job.prApprovalDraft.base}</code>, commit{' '}
                  <code>{String(job.prApprovalDraft.commitSha || '').slice(0, 7)}</code>). No PR or
                  issue comment has been created yet.
                </p>
              </div>
            </div>

            {job.prApprovalDraft.actionsWarning && (
              <div className="hitl-warning-banner">
                <AlertTriangle size={15} />
                <span>{job.prApprovalDraft.actionsWarning}</span>
              </div>
            )}

            {job.prApprovalDraft.diff && (
              <div className="hitl-diff-wrap">
                <div className="hitl-diff-toolbar">
                  <span>
                    Code Diff ({(job.prApprovalDraft.modifiedFiles || []).length} file(s) changed)
                  </span>
                  <button
                    type="button"
                    className="edit-toggle-btn"
                    onClick={() => setShowFullDiff((prev) => !prev)}
                  >
                    {showFullDiff ? 'Hide diff' : 'Show diff'}
                  </button>
                </div>
                {showFullDiff && (
                  <pre className="hitl-diff-view">
                    {job.prApprovalDraft.diff.split('\n').map((line, i) => {
                      const cls =
                        line.startsWith('+') && !line.startsWith('+++')
                          ? 'diff-add'
                          : line.startsWith('-') && !line.startsWith('---')
                            ? 'diff-del'
                            : line.startsWith('@@') || line.startsWith('diff --git')
                              ? 'diff-hunk'
                              : '';
                      return (
                        <span key={i} className={`diff-line ${cls}`}>
                          {line}
                          {'\n'}
                        </span>
                      );
                    })}
                  </pre>
                )}
              </div>
            )}

            <div className="hitl-pr-fields">
              <label>
                <span>Pull Request Title</span>
                <input
                  type="text"
                  value={prDraftTitle}
                  onChange={(e) => setPrDraftTitle(e.target.value)}
                  placeholder="Pull Request title"
                />
              </label>
              <label>
                <span>Pull Request Description</span>
                <textarea
                  rows={5}
                  value={prDraftBody}
                  onChange={(e) => setPrDraftBody(e.target.value)}
                  placeholder="Pull Request description"
                />
              </label>
            </div>

            {prDecisionError && (
              <div className="rerun-error">
                <AlertTriangle size={14} /> {prDecisionError}
              </div>
            )}

            <div className="hitl-approval-actions">
              <button
                type="button"
                className="outcome-link-btn primary"
                disabled={approvingPR || rejectingPR}
                onClick={() => handleApprovePR(false)}
              >
                {approvingPR ? (
                  <>
                    <Loader2 size={14} className="spinner" /> Creating Pull Request...
                  </>
                ) : (
                  <>
                    <GitPullRequest size={14} /> Approve &amp; Create PR
                  </>
                )}
              </button>

              <button
                type="button"
                className="outcome-link-btn danger"
                disabled={approvingPR || rejectingPR}
                onClick={handleRejectPR}
              >
                {rejectingPR ? (
                  <>
                    <Loader2 size={14} className="spinner" /> Cancelling...
                  </>
                ) : (
                  <>
                    <Ban size={14} /> Reject (Do Not Create PR)
                  </>
                )}
              </button>
            </div>
          </section>
        )}

        {/* OSS Solve Outcome Card: Issue Context, Explanation, PR & Comment Links */}
        {(isOssSolve || job.prUrl || job.issueSummary) && !isOssFind && (
          <section className="oss-outcome-card">
            <div className="oss-outcome-header">
              <div className="oss-outcome-title-wrap">
                <span className="tracker-eyebrow">CONTRIBUTION REPORT</span>
                <h2>
                  {job.issueNumber ? `#${job.issueNumber} ` : ''}
                  {job.issueTitle || 'Automated Code Resolution'}
                </h2>
              </div>

              <div className="oss-outcome-links">
                {job.issueUrl && (
                  <a href={job.issueUrl} target="_blank" rel="noreferrer" className="outcome-link-btn">
                    <CircleDot size={14} /> View Issue <ExternalLink size={12} />
                  </a>
                )}
                {job.prUrl && (
                  <a href={job.prUrl} target="_blank" rel="noreferrer" className="outcome-link-btn primary">
                    <GitPullRequest size={14} /> Pull Request {job.prNumber ? `#${job.prNumber}` : ''}{' '}
                    <ExternalLink size={12} />
                  </a>
                )}
                {job.issueCommentUrl && (
                  <a href={job.issueCommentUrl} target="_blank" rel="noreferrer" className="outcome-link-btn success">
                    <MessageSquare size={14} /> Issue Comment Posted <ExternalLink size={12} />
                  </a>
                )}
              </div>
            </div>

            {job.prBranch && (
              <div className="oss-branch-meta">
                <GitBranch size={13} />
                <span>Branch created:</span>
                <code>{job.prBranch}</code>
                {job.ciResult?.ciState && (
                  <>
                    <span>&middot;</span>
                    <strong>
                      {job.ciResult.ciState === 'CI_PASSED'
                        ? 'CI passed'
                        : `CI status: ${job.ciResult.ciState}`}
                    </strong>
                  </>
                )}
              </div>
            )}

            {job.upstreamDraft?.ciPassed && (
              <div className="oss-explanation-box">
                <div className="oss-explanation-label">
                  Fork CI passed — confirm before contacting upstream ({job.upstreamDraft.upstreamFullName})
                </div>
                <p style={{ margin: '6px 0 10px', fontSize: '0.9rem' }}>
                  Ready to open upstream PR <code>{job.upstreamDraft.head}</code> &rarr;{' '}
                  <code>{job.upstreamDraft.base}</code>
                  {job.upstreamDraft.autoCommentIssue && job.upstreamDraft.issueNumber
                    ? ` and comment on #${job.upstreamDraft.issueNumber}`
                    : ''}
                  .
                </p>
                {publishUpstreamError && (
                  <div className="rerun-error" style={{ marginBottom: 8 }}>
                    <AlertTriangle size={14} /> {publishUpstreamError}
                  </div>
                )}
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="outcome-link-btn primary"
                    disabled={publishingUpstream}
                    onClick={() => handlePublishUpstream(Boolean(job.upstreamDraft.autoCommentIssue))}
                  >
                    {publishingUpstream ? (
                      <>
                        <Loader2 size={14} className="spinner" /> Publishing Upstream...
                      </>
                    ) : (
                      <>
                        <Send size={14} /> Confirm &amp; Open Upstream PR
                      </>
                    )}
                  </button>
                  {job.upstreamDraft.autoCommentIssue && job.upstreamDraft.issueNumber && (
                    <button
                      type="button"
                      className="outcome-link-btn"
                      disabled={publishingUpstream}
                      onClick={() => handlePublishUpstream(false)}
                    >
                      Open Upstream PR Only (No Issue Comment)
                    </button>
                  )}
                </div>
              </div>
            )}

            {job.issueSummary ? (
              <div className="oss-explanation-box">
                <div className="oss-explanation-label">What was the issue &amp; how it was solved</div>
                <pre className="oss-explanation-text">{job.issueSummary}</pre>
              </div>
            ) : (
              !isTerminal && (
                <div className="oss-explanation-box pending">
                  Agent is currently analyzing the codebase and preparing the fix &amp; explanation...
                </div>
              )
            )}
          </section>
        )}

        {/* OSS Find Issues Deck: Review, Edit, Raise on GitHub, or Immediately Solve */}
        {isOssFind && (
          <section className="discovered-section">
            <div className="discovered-header">
              <div>
                <span className="tracker-eyebrow">AUDIT FINDINGS</span>
                <h2>
                  Discovered Issues ({discoveredIssues.length})
                </h2>
              </div>

              {hasDistinctUpstream && (
                <div className="raise-target-switch">
                  <span>Raise target:</span>
                  <button
                    type="button"
                    className={activeRaiseTarget === 'upstream' ? 'active' : ''}
                    onClick={() => setRaiseTargetOverride('upstream')}
                  >
                    Upstream ({job.upstreamFullName})
                  </button>
                  <button
                    type="button"
                    className={activeRaiseTarget === 'fork' ? 'active' : ''}
                    onClick={() => setRaiseTargetOverride('fork')}
                  >
                    My Fork ({job.repository?.fullName})
                  </button>
                </div>
              )}
            </div>

            {issueActionError && (
              <div className="discovered-error">
                <AlertTriangle size={15} /> {issueActionError}
              </div>
            )}

            {discoveredIssues.length === 0 ? (
              <div className="discovered-empty">
                {isTerminal
                  ? 'No high-confidence issues were detected during this audit.'
                  : 'Codebase auditor is inspecting files in the sandbox. Discovered issues will appear here once the audit finishes.'}
              </div>
            ) : (
              <div className="discovered-grid">
                {discoveredIssues.map((issue, idx) => {
                  const isEditing = editingIdx === idx;
                  const draft = editDrafts[idx] || { title: issue.title, body: issue.body };
                  return (
                    <article key={idx} className="discovered-card">
                      <div className="discovered-card-top">
                        <div className="discovered-badges">
                          <span className={`severity-pill ${issue.severity || 'medium'}`}>
                            {(issue.severity || 'medium').toUpperCase()}
                          </span>
                          <span className="category-pill">{issue.category || 'bug'}</span>
                          {issue.raisedUrl && (
                            <a
                              href={issue.raisedUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="raised-pill"
                            >
                              <Check size={12} /> Raised #{issue.raisedNumber} <ExternalLink size={11} />
                            </a>
                          )}
                        </div>

                        {!issue.raisedUrl && (
                          <button
                            type="button"
                            className="edit-toggle-btn"
                            onClick={() =>
                              isEditing ? setEditingIdx(null) : handleStartEdit(idx, issue)
                            }
                          >
                            <Pencil size={12} /> {isEditing ? 'Close editor' : 'Edit draft'}
                          </button>
                        )}
                      </div>

                      {isEditing ? (
                        <div className="discovered-editor">
                          <input
                            type="text"
                            value={draft.title}
                            onChange={(e) =>
                              setEditDrafts((prev) => ({
                                ...prev,
                                [idx]: { ...draft, title: e.target.value },
                              }))
                            }
                            placeholder="Issue title"
                          />
                          <textarea
                            rows={7}
                            value={draft.body}
                            onChange={(e) =>
                              setEditDrafts((prev) => ({
                                ...prev,
                                [idx]: { ...draft, body: e.target.value },
                              }))
                            }
                            placeholder="GitHub Markdown issue body"
                          />
                        </div>
                      ) : (
                        <>
                          <h3 className="discovered-title">{draft.title}</h3>
                          <p className="discovered-summary">{issue.summary}</p>

                          {Array.isArray(issue.files) && issue.files.length > 0 && (
                            <div className="discovered-files">
                              {issue.files.map((f) => (
                                <code key={f}>{f}</code>
                              ))}
                            </div>
                          )}

                          {issue.reproduction && (
                            <div className="discovered-block">
                              <span className="discovered-block-label">Evidence / Reproduction</span>
                              <p>{issue.reproduction}</p>
                            </div>
                          )}

                          {issue.suggestedFix && (
                            <div className="discovered-block">
                              <span className="discovered-block-label">Suggested Fix</span>
                              <p>{issue.suggestedFix}</p>
                            </div>
                          )}
                        </>
                      )}

                      <div className="discovered-actions">
                        {issue.raisedUrl ? (
                          <a
                            href={issue.raisedUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="outcome-link-btn success"
                          >
                            <CircleDot size={14} /> Open Issue #{issue.raisedNumber} on GitHub{' '}
                            <ExternalLink size={12} />
                          </a>
                        ) : (
                          <button
                            type="button"
                            className="outcome-link-btn primary"
                            onClick={() => handleRaiseDiscoveredIssue(idx, issue)}
                            disabled={raisingIdx === idx}
                          >
                            {raisingIdx === idx ? (
                              <>
                                <Loader2 size={14} className="spinner" /> Raising on GitHub...
                              </>
                            ) : (
                              <>
                                <Send size={14} /> Raise Issue on GitHub
                              </>
                            )}
                          </button>
                        )}

                        <button
                          type="button"
                          className="outcome-link-btn"
                          onClick={() => handleSolveDiscoveredIssue(idx, issue)}
                          disabled={solvingIdx === idx}
                        >
                          {solvingIdx === idx ? (
                            <>
                              <Loader2 size={14} className="spinner" /> Starting Solver...
                            </>
                          ) : (
                            <>
                              <Wrench size={14} /> Solve &amp; Open PR
                            </>
                          )}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Live Terminal Log View */}
        <div className="terminal-container">
          <div className="terminal-header">
            <div className="terminal-dots">
              <span className="dot-red" />
              <span className="dot-yellow" />
              <span className="dot-green" />
            </div>
            <Terminal size={13} /> <span>Sandbox Execution Stream</span>
          </div>
          <div className="terminal-body" ref={terminalRef}>
            {logs.length > 0 ? (
              logs.map((entry, idx) => (
                <div key={idx} className={`log-line ${entry.level || ''}`}>
                  {entry.timestamp && (
                    <span className="log-time">
                      [{new Date(entry.timestamp).toLocaleTimeString()}]
                    </span>
                  )}{' '}
                  <span className="log-arrow">›</span> {entry.message}
                </div>
              ))
            ) : (
              <div className="log-line">› Waiting for background worker to pick up job...</div>
            )}

            {!isTerminal && <div className="blinking-cursor" />}
          </div>
        </div>

        {/* GitHub CI Pipeline Runs (Post-PR Watch & Auto-Fix Loop) */}
        {ciRuns.length > 0 && (
          <div className="attempts-section">
            <h2 className="attempts-title">GitHub CI Pipeline Runs ({ciRuns.length})</h2>
            <div className="ci-runs-grid">
              {ciRuns.map((run) => {
                const outcome = (run.conclusion || run.status || 'PENDING').toLowerCase();
                const badgeClass =
                  outcome === 'success'
                    ? 'success'
                    : outcome === 'failure'
                      ? 'failed'
                      : 'running';
                return (
                  <div key={run.id} className="ci-run-card">
                    <div className="ci-run-top">
                      <span className="ci-run-name">{run.workflowName}</span>
                      <span className={`attempt-badge ${badgeClass}`}>
                        {run.conclusion || run.status}
                      </span>
                    </div>
                    <div className="ci-run-meta">
                      <code>{run.branch}</code>
                      {run.completedAt && (
                        <span>
                          &middot; {new Date(run.completedAt).toLocaleTimeString()}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Attempt History & AI Fixes */}
        {attempts.length > 0 && (
          <div className="attempts-section">
            <h2 className="attempts-title">Execution Attempts &amp; Code Changes</h2>
            <div className="attempts-list">
              {attempts.map((attempt) => (
                <div key={attempt.id} className="attempt-card">
                  <div className="attempt-header">
                    <span className="attempt-num">
                      Attempt #{attempt.attemptNumber}
                      {attempt.failureType && attempt.status === 'FAILED' ? ` · ${attempt.failureType}` : ''}
                    </span>
                    <span className={`attempt-badge ${attempt.status.toLowerCase()}`}>
                      {attempt.status}
                    </span>
                  </div>

                  {attempt.testRuns?.map((tr) => (
                    <div key={tr.id} className="attempt-test-run">
                      <FlaskConical size={14} />
                      <span>
                        {tr.totalTests > 0 ? (
                          <>
                            Tests: {tr.passedTests}/{tr.totalTests} passed
                            {tr.failedTests > 0 ? `, ${tr.failedTests} failed` : ''}
                            {tr.skippedTests > 0 ? `, ${tr.skippedTests} skipped` : ''}
                          </>
                        ) : tr.status === 'PASSED' ? (
                          <>Static/syntax check passed (no local unit test suite ran)</>
                        ) : (
                          <>Verification failed (no local unit tests passed)</>
                        )}
                        {tr.durationMs != null ? ` (${tr.durationMs}ms)` : ''}
                      </span>
                    </div>
                  ))}

                  {attempt.aiFixes?.length > 0 && (
                    <div className="attempt-fixes">
                      {attempt.aiFixes.map((fix) => (
                        <div key={fix.id} className="attempt-fix-item">
                          <FileCode2 size={14} />
                          <div>
                            <code>{fix.filePath}</code> — {fix.description}
                            {fix.commitSha && (
                              <span className="fix-sha"> ({fix.commitSha.slice(0, 7)})</span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {attempt.errorSummary && (
                    <pre className="attempt-error-summary">{attempt.errorSummary}</pre>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
