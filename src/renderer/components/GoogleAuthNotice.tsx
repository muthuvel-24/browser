import React from 'react';
import './GoogleAuthNotice.css';

interface GoogleAuthNoticeProps {
  url: string;
  onOpenInDefaultBrowser: (url: string) => void;
  onDismiss: () => void;
}

export const GoogleAuthNotice: React.FC<GoogleAuthNoticeProps> = ({
  url,
  onOpenInDefaultBrowser,
  onDismiss,
}) => {
  return (
    <div className="google-auth-notice" role="alert">
      <div className="google-auth-notice-content">
        <div className="google-auth-notice-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
            <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
          </svg>
        </div>
        <div className="google-auth-notice-text">
          <span className="google-auth-notice-title">Google Sign-In Protected:</span>
          <span className="google-auth-notice-desc">
            Google restricts account sign-in inside embedded applications (RFC 8252). You can securely complete sign-in using your system default browser.
          </span>
        </div>
      </div>
      <div className="google-auth-notice-actions">
        <button
          type="button"
          className="google-auth-notice-btn-primary"
          onClick={() => onOpenInDefaultBrowser(url)}
          title="Open Google Sign-In in your default browser"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ marginRight: '6px' }}>
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
            <polyline points="15 3 21 3 21 9"></polyline>
            <line x1="10" y1="14" x2="21" y2="3"></line>
          </svg>
          Open in Default Browser
        </button>
        <button
          type="button"
          className="google-auth-notice-btn-close"
          onClick={onDismiss}
          title="Dismiss this notice"
          aria-label="Dismiss"
        >
          &times;
        </button>
      </div>
    </div>
  );
};

export default GoogleAuthNotice;
