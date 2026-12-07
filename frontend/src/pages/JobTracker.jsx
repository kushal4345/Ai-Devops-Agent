import React, { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { getJobStatus } from '../api/jobs';
import {
  Activity,
  ArrowLeft,
  Terminal,
  CheckCircle,
  XCircle,
  Loader2,
  GitBranch,
  FileCode2,
  FlaskConical,
} from 'lucide-react';
import './JobTracker.css';

const STAGES = ['QUEUED', 'CLONING', 'ANALYZING', 'TESTING', 'FIXING', 'VERIFYING', 'SUCCESS'];

export default function JobTracker() {
  const { jobId } = useParams();
  const navigate = useNavigate();
  const [job, setJob] = useState(null);
  const [error, setError] = useState('');
  const terminalRef = useRef(null);

  // Poll for job updates every 2 seconds until terminal state
  useEffect(() => {
    let active = true;
    const fetchJob = async () => {
      try {
        const data = await getJobStatus(jobId);
        if (active) setJob(data);
      } catch (err) {
        if (active) setError('Failed to fetch job status.');
      }
    };

    fetchJob();
    const interval = setInterval(() => {
      if (job?.status !== 'SUCCESS' && job?.status !== 'FAILED' && job?.status !== 'CANCELLED') {
        fetchJob();
      }
    }, 2000);

    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [jobId, job?.status]);

  // Auto-scroll terminal to bottom
  useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.scrollTop = terminalRef.current.scrollHeight;
    }
  }, [job?.logs?.length, job?.status]);

  if (error) return <div className="job-error">{error}</div>;
  if (!job) {
    return (
      <div className="job-loading">
        <Loader2 className="spinner" size={32} /> Loading...
      </div>
    );
  }

  const isFailed = job.status === 'FAILED' || job.status === 'CANCELLED';
  const currentStageIndex = STAGES.indexOf(job.status);
  const isTerminal = job.status === 'SUCCESS' || isFailed;
  const logs = Array.isArray(job.logs) ? job.logs : [];
  const attempts = Array.isArray(job.jobAttempts) ? job.jobAttempts : [];

  return (
    <div className="tracker-wrapper">
      <nav className="tracker-nav">
        <button className="back-btn" onClick={() => navigate('/dashboard')}>
          <ArrowLeft size={18} /> Dashboard
        </button>
        <div className="tracker-brand">
          <Activity size={16} className="tracker-brand-icon" />
          <span>AutoOps <span className="brand-accent">AI</span></span>
        </div>
        <div className="repo-info">
          <GitBranch size={16} />
          <span>
            {job.repository?.fullName || 'Repository'} / {job.branch}
          </span>
        </div>
      </nav>

      <main className="tracker-main">
        <div className="tracker-header">
          <div className="tracker-header-top">
            <h1>Analysis Pipeline</h1>
            <span className={`tracker-status-pill ${job.status.toLowerCase()}`}>
              {job.status}
            </span>
          </div>
          <p>
            Job ID: <code>{jobId}</code> &bull; Attempts: <strong>{job.attemptCount || attempts.length || 0}</strong>
          </p>
        </div>

        {/* Pipeline Stepper */}
        <div className="stepper-container">
          {STAGES.map((stage, index) => {
            let stateClass = 'pending';
            let label = stage;

            if (job.status === 'SUCCESS') {
              stateClass = 'completed';
            } else if (isFailed) {
              if (index === STAGES.length - 1) {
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
                    <CheckCircle size={18} />
                  ) : stateClass === 'failed' ? (
                    <XCircle size={18} />
                  ) : stateClass === 'active' ? (
                    <Loader2 size={18} className="spinner" />
                  ) : (
                    <div className="dot" />
                  )}
                </div>
                <div className="step-label">{label}</div>
                {index < STAGES.length - 1 && <div className="step-connector" />}
              </div>
            );
          })}
        </div>

        {/* Live Terminal Log View */}
        <div className="terminal-container">
          <div className="terminal-header">
            <div className="terminal-dots">
              <span className="dot-red" />
              <span className="dot-yellow" />
              <span className="dot-green" />
            </div>
            <Terminal size={14} /> <span>AutoOps AI — Live Execution Logs</span>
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
                  ➔ {entry.message}
                </div>
              ))
            ) : (
              <div className="log-line">➔ Waiting for background worker to pick up job...</div>
            )}

            {!isTerminal && <div className="blinking-cursor">_</div>}
          </div>
        </div>

        {/* Attempt History & AI Fixes */}
        {attempts.length > 0 && (
          <div className="attempts-section">
            <h2 className="attempts-title">Execution Attempts &amp; AI Fixes</h2>
            <div className="attempts-list">
              {attempts.map((attempt) => (
                <div key={attempt.id} className="attempt-card">
                  <div className="attempt-header">
                    <span className="attempt-num">Attempt #{attempt.attemptNumber}</span>
                    <span className={`attempt-badge ${attempt.status.toLowerCase()}`}>
                      {attempt.status}
                    </span>
                  </div>

                  {attempt.testRuns?.map((tr) => (
                    <div key={tr.id} className="attempt-test-run">
                      <FlaskConical size={14} />
                      <span>
                        Tests: {tr.passedTests}/{tr.totalTests} passed
                        {tr.failedTests > 0 ? `, ${tr.failedTests} failed` : ''}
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
