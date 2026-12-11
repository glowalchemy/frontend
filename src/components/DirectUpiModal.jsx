import React, { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { FiCheckCircle, FiClock, FiCopy, FiExternalLink, FiRefreshCw, FiX, FiAlertCircle } from 'react-icons/fi';
import { getDirectUpiStatus, submitDirectUpiReference } from '../api/payments';

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'expired', 'cancelled', 'refunded']);
const MAX_POLLS = 180; // 15 minutes at 5s interval

export default function DirectUpiModal({ session, onConfirmed, onClose }) {
    const [status, setStatus] = useState(session?.status || 'pending');
    const [qrDataUrl, setQrDataUrl] = useState('');
    const [utr, setUtr] = useState('');
    const [submittingUtr, setSubmittingUtr] = useState(false);
    const [checking, setChecking] = useState(false);
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');
    const [secondsLeft, setSecondsLeft] = useState(() => {
        const exp = session?.expiresAt ? new Date(session.expiresAt).getTime() : 0;
        return exp ? Math.max(0, Math.floor((exp - Date.now()) / 1000)) : 900;
    });

    const pollCountRef = useRef(0);

    // Generate QR locally from server-supplied NPCI upi:// URI
    useEffect(() => {
        let cancelled = false;
        if (!session?.upiUri) return undefined;
        QRCode.toDataURL(session.upiUri, { width: 220, margin: 2 })
            .then((url) => {
                if (!cancelled) setQrDataUrl(url);
            })
            .catch(() => {
                if (!cancelled) setQrDataUrl('');
            });
        return () => { cancelled = true; };
    }, [session?.upiUri]);

    // Countdown timer
    useEffect(() => {
        if (TERMINAL_STATUSES.has(status)) return undefined;
        const timer = setInterval(() => {
            const exp = session?.expiresAt ? new Date(session.expiresAt).getTime() : 0;
            const left = exp ? Math.max(0, Math.floor((exp - Date.now()) / 1000)) : 0;
            setSecondsLeft(left);
            if (left <= 0) {
                setStatus((prev) => (prev === 'pending' ? 'expired' : prev));
                clearInterval(timer);
            }
        }, 1000);
        return () => clearInterval(timer);
    }, [session?.expiresAt, status]);

    const checkStatus = async () => {
        if (!session?.paymentId || checking) return;
        setChecking(true);
        setError('');
        try {
            const resp = await getDirectUpiStatus(session.paymentId);
            const d = resp?.data || {};
            const nextStatus = String(d.status || status);
            setStatus(nextStatus);

            if (nextStatus === 'completed' && d.order) {
                try { localStorage.removeItem('lastDirectUpiPaymentId'); } catch (_e) { /* ignore */ }
                onConfirmed?.(d);
            } else if (nextStatus === 'expired') {
                setMessage('This payment session has expired. Please start a new payment.');
            } else if (nextStatus === 'failed') {
                setError('Payment was not confirmed. Please retry or choose another payment method.');
            }
        } catch (err) {
            setError(err?.response?.data?.message || 'Unable to check payment status right now.');
        } finally {
            setChecking(false);
        }
    };

    // Bounded polling every 5s when not terminal
    useEffect(() => {
        if (!session?.paymentId || TERMINAL_STATUSES.has(status)) return undefined;
        const interval = setInterval(() => {
            if (pollCountRef.current >= MAX_POLLS) {
                clearInterval(interval);
                return;
            }
            pollCountRef.current += 1;
            void checkStatus();
        }, 5000);
        return () => clearInterval(interval);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [session?.paymentId, status]);

    const handleSubmitUtr = async (e) => {
        e.preventDefault();
        setError('');
        setMessage('');
        const cleaned = String(utr || '').replace(/\D/g, '');
        if (!/^\d{12}$/.test(cleaned)) {
            setError('Please enter a valid 12-digit UTR / UPI reference number.');
            return;
        }
        setSubmittingUtr(true);
        try {
            const resp = await submitDirectUpiReference({
                paymentId: session.paymentId,
                utr: cleaned,
            });
            setStatus(resp?.status || 'under_review');
            setMessage(resp?.message || 'UTR submitted for bank reconciliation.');
        } catch (err) {
            setError(err?.response?.data?.message || 'Failed to submit UTR reference.');
        } finally {
            setSubmittingUtr(false);
        }
    };

    const copyUri = async () => {
        try {
            await navigator.clipboard.writeText(session?.upiUri || '');
            setMessage('UPI payment link copied.');
        } catch (_e) {
            // ignore
        }
    };

    const mins = String(Math.floor(secondsLeft / 60)).padStart(2, '0');
    const secs = String(secondsLeft % 60).padStart(2, '0');
    const intentLinks = session?.intentLinks || {};

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 overflow-y-auto">
            <div className="w-full max-w-md rounded-2xl bg-glowalchemy-white border border-glowalchemy-sand shadow-2xl p-6 relative">
                <button
                    type="button"
                    onClick={onClose}
                    aria-label="Close UPI payment modal"
                    className="absolute top-4 right-4 w-8 h-8 rounded-full flex items-center justify-center border border-glowalchemy-sand text-glowalchemy-charcoal hover:bg-glowalchemy-ivory"
                >
                    <FiX />
                </button>

                <div className="text-center">
                    <div className="text-xs font-semibold uppercase tracking-wider text-glowalchemy-warm-gray">
                        Pay using UPI
                    </div>
                    <h3 className="text-xl font-extrabold text-glowalchemy-charcoal mt-1">
                        {session?.merchantName || 'GlowAlchemy'}
                    </h3>
                    <div className="text-3xl font-extrabold text-glowalchemy-terracotta mt-2">
                        ₹{Number(session?.amount || 0).toFixed(2)}
                    </div>
                    <div className="text-xs text-glowalchemy-warm-gray mt-1">
                        Ref: {session?.merchantOrderId}
                    </div>
                </div>

                {/* Expiry & Status Bar */}
                <div className="mt-4 flex items-center justify-between rounded-xl bg-glowalchemy-ivory border border-glowalchemy-sand px-3 py-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-glowalchemy-charcoal">
                        <FiClock /> Expires in {mins}:{secs}
                    </span>
                    <span className="font-bold uppercase text-glowalchemy-terracotta">
                        {status.replace('_', ' ')}
                    </span>
                </div>

                {/* Dynamic QR Code */}
                {status !== 'expired' && status !== 'failed' && qrDataUrl ? (
                    <div className="mt-4 flex flex-col items-center">
                        <div className="p-3 bg-white rounded-xl border border-glowalchemy-sand">
                            <img src={qrDataUrl} alt="Direct UPI QR Code" className="w-48 h-48" />
                        </div>
                        <p className="text-xs text-glowalchemy-warm-gray mt-2 text-center">
                            Scan with Google Pay, PhonePe, Paytm, or BHIM
                        </p>
                    </div>
                ) : null}

                {/* Mobile UPI Intent Buttons */}
                {status !== 'expired' && status !== 'failed' ? (
                    <div className="mt-4">
                        <div className="text-xs font-semibold text-glowalchemy-charcoal mb-2">
                            Or pay directly using a UPI app
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                            <a href={intentLinks.gpay || session?.upiUri} className="flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl border border-glowalchemy-sand bg-white text-xs font-semibold text-glowalchemy-charcoal hover:bg-glowalchemy-ivory">
                                Google Pay <FiExternalLink className="w-3 h-3" />
                            </a>
                            <a href={intentLinks.phonepe || session?.upiUri} className="flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl border border-glowalchemy-sand bg-white text-xs font-semibold text-glowalchemy-charcoal hover:bg-glowalchemy-ivory">
                                PhonePe App <FiExternalLink className="w-3 h-3" />
                            </a>
                            <a href={intentLinks.paytm || session?.upiUri} className="flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl border border-glowalchemy-sand bg-white text-xs font-semibold text-glowalchemy-charcoal hover:bg-glowalchemy-ivory">
                                Paytm <FiExternalLink className="w-3 h-3" />
                            </a>
                            <a href={intentLinks.bhim || session?.upiUri} className="flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl border border-glowalchemy-sand bg-white text-xs font-semibold text-glowalchemy-charcoal hover:bg-glowalchemy-ivory">
                                BHIM / Any UPI <FiExternalLink className="w-3 h-3" />
                            </a>
                        </div>
                        <button
                            type="button"
                            onClick={copyUri}
                            className="mt-2 w-full inline-flex items-center justify-center gap-1.5 py-1.5 text-xs text-glowalchemy-warm-gray hover:text-glowalchemy-charcoal"
                        >
                            <FiCopy className="w-3.5 h-3.5" /> Copy UPI Payment Link
                        </button>
                    </div>
                ) : null}

                {/* Manual Bank Reconciliation UTR Submission (when autoVerify is disabled) */}
                {!session?.autoVerify && status !== 'expired' && status !== 'failed' && status !== 'completed' ? (
                    <form onSubmit={handleSubmitUtr} className="mt-4 pt-4 border-t border-glowalchemy-sand space-y-2">
                        <div className="text-xs text-glowalchemy-warm-gray">
                            After completing payment in your UPI app, enter the 12-digit UTR / Reference number for bank verification. Do not pay twice while verification is pending.
                        </div>
                        <div className="flex gap-2">
                            <input
                                type="text"
                                inputMode="numeric"
                                maxLength={12}
                                value={utr}
                                onChange={(e) => setUtr(e.target.value)}
                                placeholder="12-digit UTR number"
                                className="flex-1 rounded-xl border border-glowalchemy-sand bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-glowalchemy-sand"
                            />
                            <button
                                type="submit"
                                disabled={submittingUtr}
                                className="px-4 py-2 rounded-xl bg-glowalchemy-terracotta text-white text-xs font-bold disabled:opacity-50"
                            >
                                {submittingUtr ? 'Saving...' : 'Submit UTR'}
                            </button>
                        </div>
                    </form>
                ) : null}

                {message ? (
                    <div className="mt-3 flex items-start gap-2 rounded-xl bg-green-50 border border-green-200 text-green-800 px-3 py-2 text-xs">
                        <FiCheckCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
                        <span>{message}</span>
                    </div>
                ) : null}

                {error ? (
                    <div className="mt-3 flex items-start gap-2 rounded-xl bg-red-50 border border-red-200 text-red-700 px-3 py-2 text-xs">
                        <FiAlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
                        <span>{error}</span>
                    </div>
                ) : null}

                <div className="mt-4 flex gap-2">
                    <button
                        type="button"
                        onClick={checkStatus}
                        disabled={checking}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 py-2.5 rounded-xl border border-glowalchemy-sand bg-white text-xs font-bold text-glowalchemy-charcoal hover:bg-glowalchemy-ivory disabled:opacity-50"
                    >
                        <FiRefreshCw className={checking ? 'animate-spin' : ''} />
                        {checking ? 'Checking...' : 'Check Payment Status'}
                    </button>
                    <button
                        type="button"
                        onClick={onClose}
                        className="px-4 py-2.5 rounded-xl border border-glowalchemy-sand text-xs font-semibold text-glowalchemy-warm-gray hover:text-glowalchemy-charcoal"
                    >
                        Back to Checkout
                    </button>
                </div>
            </div>
        </div>
    );
}
