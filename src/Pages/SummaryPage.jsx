import React, { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { FaArrowLeft } from 'react-icons/fa';
import { apiClient } from '../api/client';
import { useCart } from '../context/CartContext';
import { trackPurchase } from '../utils/metaPixelSdk';

import { FALLBACK_IMAGE_DATA_URI, resolveCartOrOrderItemImage } from '../utils/productImage';

const FALLBACK_IMAGE = FALLBACK_IMAGE_DATA_URI;

// Helper to build Purchase tracking payload from order data
const buildPurchasePayload = (order, fallbackData = {}) => ({
    orderId: order._id || order.orderId || fallbackData.orderId,
    items: order.items || [],
    total: order.total || order.totalAmount || fallbackData.total,
    // User data for advanced matching
    email: order.customer?.email || order.email || fallbackData.customer?.email,
    phone: order.customer?.phone || order.phone || fallbackData.customer?.phone,
    firstName: order.customer?.firstName || order.customer?.name?.split(' ')[0] || fallbackData.customer?.firstName,
    lastName: order.customer?.lastName || order.customer?.name?.split(' ').slice(1).join(' ') || fallbackData.customer?.lastName,
    // Address info
    city: order.address?.city || fallbackData.address?.city,
    state: order.address?.state || fallbackData.address?.state,
    country: order.address?.country || fallbackData.address?.country,
    postalCode: order.address?.postalCode || order.address?.pincode || fallbackData.address?.postalCode || fallbackData.address?.pincode
});

const SummaryPage = () => {
    const location = useLocation();
    const navigate = useNavigate();
    const { clearCart } = useCart();

    const [paymentStatus, setPaymentStatus] = useState('unknown');
    const [paymentMessage, setPaymentMessage] = useState('');
    const [checking, setChecking] = useState(false);
    const [cartCleared, setCartCleared] = useState(false);
    const [createdOrder, setCreatedOrder] = useState(null);
    const [fetchedOrder, setFetchedOrder] = useState(null); // Store order from backend

    const getLastMerchantOrderId = () => {
        try {
            const sp = new URLSearchParams(window.location.search || '');
            const candidates = [
                sp.get('merchantOrderId'),
                sp.get('merchantTransactionId'),
                sp.get('merchant_order_id'),
                sp.get('merchant_transaction_id'),
                sp.get('transactionId'),
            ].filter(Boolean);
            if (candidates[0]) return String(candidates[0]);
        } catch (_e) {
            // ignore
        }

        try {
            const id = localStorage.getItem('lastPaymentProviderOrderId');
            return id ? String(id) : '';
        } catch (_e) {
            return '';
        }
    };

    const refreshPhonePeStatus = async () => {
        const merchantOrderId = getLastMerchantOrderId();
        if (!merchantOrderId) {
            setPaymentStatus('unknown');
            setPaymentMessage('Payment status not available. Please try again from checkout.');
            return;
        }

        setChecking(true);
        try {
            const { fetchPaymentStatus } = await import('../api/payments');
            const resp = await fetchPaymentStatus(merchantOrderId);
            const providerState = String(resp?.data?.data?.state || resp?.data?.data?.status || resp?.data?.data?.data?.state || '').toUpperCase();

            if (providerState === 'COMPLETED' || providerState === 'SUCCESS') {
                setPaymentStatus('completed');
                setPaymentMessage('Payment successful.');
                
                // Create order in database after successful payment
                // Backend will get orderData from payment.metadata (MongoDB)
                try {
                    const paymentId = localStorage.getItem('lastPaymentId');
                    if (paymentId) {
                        const { verifyPayment } = await import('../api/payments');
                        const verifyResp = await verifyPayment({
                            paymentId,
                            status: 'completed'
                            // orderData will be loaded by backend from payment.metadata
                        });
                        
                        // Use order details from verify response (backend returns full order)
                        const orderFromResponse = verifyResp.data?.order;
                        if (orderFromResponse) {
                            setFetchedOrder(orderFromResponse);
                            
                            // Meta Pixel: Track Purchase event (fired only once due to deduplication)
                            trackPurchase(buildPurchasePayload(orderFromResponse, { orderId: verifyResp.data?.orderId || paymentId, total: orderFromResponse.total ?? orderFromResponse.totalAmount ?? 0 }));
                        }
                        
                        // Store created order info to display in UI
                        setCreatedOrder({
                            orderId: verifyResp.data?.orderId || paymentId,
                            orderNumber: verifyResp.data?.orderNumber || ''
                        });
                    }
                } catch (verifyError) {
                    console.error('[SummaryPage] Failed to create order after payment:', verifyError);
                }
                return;
            }
            if (providerState === 'FAILED') {
                setPaymentStatus('failed');
                setPaymentMessage('Payment failed or was cancelled. Order is not placed.');
                return;
            }

            setPaymentStatus('pending');
            setPaymentMessage('Payment is pending. If you have paid, please wait and retry.');
        } catch (e) {
            const msg = e?.response?.data?.message || e?.response?.data?.error || e?.message || 'Failed to check payment status';
            setPaymentStatus('unknown');
            setPaymentMessage(String(msg));
        } finally {
            setChecking(false);
        }
    };

    const data = useMemo(() => {
        const state = (location && location.state) ? location.state : {};
        
        // If location.state is empty (after PhonePe redirect), try localStorage
        let items = Array.isArray(state.items) ? state.items : [];
        let subtotal = state.subtotal;
        let shipping = state.shipping;
        let tax = state.tax;
        let codCharge = state.codCharge;
        let total = state.total;
        let address = state.address;
        let customer = state.customer;
        let paymentMethod = state.paymentMethod;
        
        if (!items.length && !subtotal && !total) {
            try {
                const saved = localStorage.getItem('lastOrderData');
                if (saved) {
                    const parsed = JSON.parse(saved);
                    items = Array.isArray(parsed?.items) ? parsed.items : [];
                    subtotal = parsed?.subtotal;
                    shipping = parsed?.shipping;
                    tax = parsed?.tax;
                    codCharge = parsed?.codCharge;
                    total = parsed?.total;
                    address = parsed?.address;
                    customer = parsed?.customer;
                    paymentMethod = parsed?.paymentMethod || 'phonepe';
                }
            } catch (_e) {
                // ignore
            }
        }
        
        const money = (v) => Math.round((Number(v ?? 0) || 0) * 100) / 100;

        const calculatedSubtotal = money(subtotal ?? items.reduce((sum, it) => {
            const qty = Number(it?.quantity ?? 0) || 0;
            const price = Number(it?.price ?? it?.product?.price ?? 0) || 0;
            return sum + price * qty;
        }, 0));

        const calculatedShipping = money(shipping ?? 0);
        const calculatedTax = money(tax ?? 0);
        const calculatedCodCharge = money(codCharge ?? 0);
        const calculatedTotal = money(total ?? (calculatedSubtotal + calculatedShipping + calculatedTax + calculatedCodCharge));

        return {
            orderId: String(state.orderId ?? state.id ?? '') || '',
            orderNumber: String(state.orderNumber ?? '') || '',
            items,
            subtotal: calculatedSubtotal,
            shipping: calculatedShipping,
            tax: calculatedTax,
            codCharge: calculatedCodCharge,
            total: calculatedTotal,
            address: address ?? null,
            customer: customer ?? null,
            paymentMethod: String(paymentMethod ?? '') || '',
        };
    }, [location]);

    // Mongo ObjectId of the placed order — used for the "View Order" deep link.
    // createdOrder.orderId may be a payment id, so it is intentionally excluded.
    const trackOrderId = String(data.orderId || fetchedOrder?._id || fetchedOrder?.id || '').trim();
    const viewOrderPath = trackOrderId ? `/order-tracking?id=${encodeURIComponent(trackOrderId)}` : '/orders';

    useEffect(() => {
        const pm = String(data.paymentMethod || '').toLowerCase();
        if (pm === 'cod') {
            setPaymentStatus('completed');
            setPaymentMessage('Order placed with Cash on Delivery.');
            return;
        }

        void refreshPhonePeStatus();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [data.paymentMethod]);

    useEffect(() => {
        if (paymentStatus !== 'completed') return;
        if (cartCleared) return;

        let mode = 'cart';
        try {
            mode = String(localStorage.getItem('last_checkout_mode') || 'cart').toLowerCase();
        } catch (_e) {
            mode = 'cart';
        }

        if (mode !== 'cart') {
            setCartCleared(true);
            return;
        }

        void (async () => {
            try {
                await clearCart();
            } catch (_e) {
                // ignore
            } finally {
                setCartCleared(true);
                try {
                    localStorage.removeItem('last_checkout_mode');
                    localStorage.removeItem('lastPaymentProviderOrderId');
                    localStorage.removeItem('lastPaymentId');
                    localStorage.removeItem('lastOrderId');
                    localStorage.removeItem('lastOrderData'); // Clear cart once after successful payment
                } catch (_e2) {
                    // ignore
                }
            }
        })();
    }, [paymentStatus, cartCleared, clearCart]);

    useEffect(() => {
        if (paymentStatus === 'completed' && !cartCleared) {
            clearCart();
            setCartCleared(true);
            
            // Meta Pixel: Track Purchase as fallback (if not tracked from backend response)
            // Uses data from localStorage/session state for backup tracking
            // Only track if we have valid order data and haven't already tracked from API response
            const hasOrderData = data?.orderId && Array.isArray(data.items) && data.items.length > 0 && Number(data.total) > 0;
            if (hasOrderData && !fetchedOrder) {
                trackPurchase(buildPurchasePayload(
                    { orderId: data.orderId, items: data.items, total: data.total },
                    { customer: data.customer, address: data.address }
                ));
            }
        }
    }, [paymentStatus, cartCleared, clearCart, data, fetchedOrder]);

    return (
        <div className="relative min-h-screen bg-[var(--color-background)]">
            <div className="pt-32 sm:pt-36 pb-8 px-3 sm:px-6 lg:px-8">
                <div className="flex items-center justify-between mb-3 sm:mb-6">
                    <button
                        type="button"
                        onClick={() => navigate(-1)}
                        className="inline-flex items-center text-[13px] sm:text-sm text-brand-muted hover:text-[var(--color-primary)]"
                    >
                        <FaArrowLeft className="mr-2" />
                        Back
                    </button>
                    <h1 className="text-[18px] sm:text-[24px] font-bold text-brand-ink">Summary</h1>
                    <div className="w-10" />
                </div>

                <div className="mb-3 sm:mb-6 overflow-x-auto">
                    <div className="bg-white border border-brand-line rounded-lg px-2 sm:px-4 py-2.5 min-w-[320px]">
                        <div className="flex items-center justify-between text-[9px] sm:text-[13px] whitespace-nowrap">
                            <div className="flex items-center gap-1 sm:gap-2 text-brand-primary">
                                <div className="w-4 h-4 sm:w-6 sm:h-6 rounded-full flex items-center justify-center text-[9px] sm:text-[11px] font-bold bg-brand-primary text-white">1</div>
                                <span className="font-semibold">Cart</span>
                            </div>
                            <div className="flex-1 h-[2px] mx-1 sm:mx-4 bg-brand-primary/20 min-w-[20px]" />
                            <div className="flex items-center gap-1 sm:gap-2 text-brand-primary">
                                <div className="w-4 h-4 sm:w-6 sm:h-6 rounded-full flex items-center justify-center text-[9px] sm:text-[11px] font-bold bg-brand-primary text-white">2</div>
                                <span className="font-semibold">Address</span>
                            </div>
                            <div className="flex-1 h-[2px] mx-1 sm:mx-4 bg-brand-primary/20 min-w-[20px]" />
                            <div className="flex items-center gap-1 sm:gap-2 text-brand-primary">
                                <div className="w-4 h-4 sm:w-6 sm:h-6 rounded-full flex items-center justify-center text-[9px] sm:text-[11px] font-bold bg-brand-primary text-white">3</div>
                                <span className="font-semibold">Payment</span>
                            </div>
                            <div className="flex-1 h-[2px] mx-1 sm:mx-4 bg-brand-line min-w-[20px]" />
                            <div className="flex items-center gap-1 sm:gap-2 text-[var(--color-primary)]">
                                <div className="w-4 h-4 sm:w-6 sm:h-6 rounded-full flex items-center justify-center text-[9px] sm:text-[11px] font-bold bg-[var(--color-primary)] text-white">4</div>
                                <span className="font-semibold">Summary</span>
                            </div>
                        </div>
                    </div>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 sm:gap-6 lg:gap-8 min-w-0">
                    <div className="lg:col-span-2 min-w-0 space-y-3">
                        <div className="bg-white rounded-lg border border-brand-line p-4">
                            {paymentStatus === 'completed' ? (
                                <div className="flex items-start gap-3">
                                    <div className="mt-0.5 h-9 w-9 rounded-full bg-status-success/15 text-status-success flex items-center justify-center flex-shrink-0">
                                        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                                        </svg>
                                    </div>
                                    <div className="min-w-0">
                                        <div className="text-sm font-semibold text-brand-ink">Order placed successfully</div>
                                        <div className="text-xs text-brand-muted mt-1">
                                            {paymentMessage || 'Your order has been confirmed.'}
                                        </div>
                                        {(createdOrder?.orderNumber || fetchedOrder?.orderNumber || data.orderNumber) ? (
                                            <div className="text-xs text-brand-muted mt-1">Order #: <span className="font-mono font-semibold text-brand-ink">{createdOrder?.orderNumber || fetchedOrder?.orderNumber || data.orderNumber}</span></div>
                                        ) : (createdOrder?.orderId || fetchedOrder?._id || data.orderId) ? (
                                            <div className="text-xs text-brand-muted mt-1">Order ID: <span className="font-mono font-semibold text-brand-ink">{createdOrder?.orderId || fetchedOrder?._id || data.orderId}</span></div>
                                        ) : null}
                                        {(fetchedOrder?.paymentMethod || data.paymentMethod) ? (
                                            <div className="text-xs text-brand-muted mt-1">Payment: {(fetchedOrder?.paymentMethod || data.paymentMethod).toUpperCase()}</div>
                                        ) : null}
                                    </div>
                                </div>
                            ) : (
                                <>
                                    <div className="text-sm font-semibold text-brand-ink">Payment not completed</div>
                                    <div className="text-xs text-brand-muted mt-1">{paymentMessage || 'Please complete payment to place your order.'}</div>
                                    <div className="mt-3 flex gap-2">
                                        <button
                                            type="button"
                                            onClick={refreshPhonePeStatus}
                                            disabled={checking}
                                            className="h-9 px-3 inline-flex items-center justify-center rounded-md bg-[var(--color-primary)] text-white text-xs font-semibold disabled:opacity-60"
                                        >
                                            {checking ? 'Checking...' : 'Retry Status'}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => navigate('/checkout')}
                                            className="h-9 px-3 inline-flex items-center justify-center rounded-md border border-brand-line bg-white text-brand-ink text-xs font-semibold"
                                        >
                                            Back to Checkout
                                        </button>
                                    </div>
                                </>
                            )}
                        </div>

                        {(fetchedOrder?.address || data.address) ? (
                            <div className="bg-white rounded-lg border border-brand-line p-4">
                                <div className="text-sm font-semibold text-brand-ink mb-2">Delivery Address</div>
                                <div className="text-[13px] text-brand-muted leading-5">
                                    {(fetchedOrder?.customer?.name || data.customer?.name) ? (<div className="font-semibold">{fetchedOrder?.customer?.name || data.customer?.name}</div>) : null}
                                    {(fetchedOrder?.customer?.phone || data.customer?.phone) ? (<div className="text-brand-muted">{fetchedOrder?.customer?.phone || data.customer?.phone}</div>) : null}
                                    <div className="mt-1">
                                        {(fetchedOrder?.address?.line1 || data.address?.line1) || ''}{(fetchedOrder?.address?.line2 || data.address?.line2) ? `, ${fetchedOrder?.address?.line2 || data.address?.line2}` : ''}
                                    </div>
                                    <div>
                                        {(fetchedOrder?.address?.city || data.address?.city) || ''}{(fetchedOrder?.address?.state || data.address?.state) ? `, ${fetchedOrder?.address?.state || data.address?.state}` : ''}{(fetchedOrder?.address?.postalCode || data.address?.postalCode) ? ` - ${fetchedOrder?.address?.postalCode || data.address?.postalCode}` : ''}
                                    </div>
                                    {(fetchedOrder?.address?.country || data.address?.country) ? (<div>{fetchedOrder?.address?.country || data.address?.country}</div>) : null}
                                </div>
                            </div>
                        ) : null}

                        <div className="bg-white rounded-lg border border-brand-line p-4">
                            <div className="text-sm font-semibold text-brand-ink mb-3">Items</div>
                            <div className="space-y-3">
                                {(fetchedOrder?.items || data.items).map((item, idx) => {
                                    const pid = item?.product?._id || item?.productId || item?._id || item?.product || idx;
                                    const name = item?.product?.name || item?.name || '';
                                    const image = resolveCartOrOrderItemImage(item) || FALLBACK_IMAGE;
                                    const qty = Number(item?.quantity ?? 0) || 0;
                                    const price = Number(item?.price ?? item?.product?.price ?? 0) || 0;
                                    return (
                                        <div key={`${pid}-${item?.size || ''}-${item?.color || ''}-${idx}`} className="flex gap-3">
                                            <img
                                                src={image}
                                                alt={name}
                                                className="w-14 h-14 rounded-md border border-brand-line object-contain bg-white"
                                                onError={(e) => { e.currentTarget.onerror = null; e.currentTarget.src = FALLBACK_IMAGE; }}
                                            />
                                            <div className="min-w-0 flex-1">
                                                <div className="text-[13px] font-semibold text-brand-ink truncate">{name}</div>
                                                {(item?.selectedSize || item?.selectedColor || item?.size || item?.color) ? (
                                                    <div className="text-[12px] text-brand-muted mt-0.5">
                                                        {(item?.selectedSize || item?.size) ? `Size: ${item.selectedSize || item.size}` : ''}
                                                        {(item?.selectedSize || item?.size) && (item?.selectedColor || item?.color) ? ' | ' : ''}
                                                        {(item?.selectedColor || item?.color) ? `Color: ${item.selectedColor || item.color}` : ''}
                                                    </div>
                                                ) : null}
                                                <div className="text-[12px] text-brand-muted mt-0.5">Qty: {qty}</div>
                                            </div>
                                            <div className="text-[13px] font-semibold text-brand-ink">₹{(price * qty).toFixed(2)}</div>
                                        </div>
                                    );
                                })}
                            </div>
                        </div>

                        <div className="flex gap-3">
                            {paymentStatus === 'completed' ? (
                                <Link
                                    to={viewOrderPath}
                                    className="flex-1 h-11 inline-flex items-center justify-center rounded-lg bg-[var(--color-primary)] text-white text-sm font-semibold"
                                >
                                    View Order
                                </Link>
                            ) : (
                                <Link
                                    to="/cart"
                                    className="flex-1 h-11 inline-flex items-center justify-center rounded-lg border border-brand-line bg-white text-brand-ink text-sm font-semibold"
                                >
                                    Back to Cart
                                </Link>
                            )}
                            <Link
                                to="/"
                                className="flex-1 h-11 inline-flex items-center justify-center rounded-lg border border-brand-line bg-white text-brand-ink text-sm font-semibold"
                            >
                                Continue Shopping
                            </Link>
                        </div>
                    </div>

                    <div className="lg:col-span-1">
                        <div className="bg-white rounded-lg border border-brand-line p-4 lg:sticky lg:top-4">
                            <div className="text-sm font-semibold text-brand-ink mb-3">Price Details</div>
                            <div className="space-y-2 text-[13px]">
                                <div className="flex justify-between text-brand-muted"><span>Subtotal</span><span className="font-semibold">₹{Number((fetchedOrder?.subtotal ?? data.subtotal) || 0).toFixed(2)}</span></div>
                                <div className="flex justify-between text-brand-muted"><span>GST / Tax</span><span className="font-semibold">₹{Number((fetchedOrder?.tax ?? data.tax) || 0).toFixed(2)}</span></div>
                                <div className="flex justify-between text-brand-muted"><span>Shipping</span><span className="font-semibold">{Number((fetchedOrder?.shipping ?? data.shipping) || 0) === 0 ? 'FREE' : `₹${Number((fetchedOrder?.shipping ?? data.shipping) || 0).toFixed(2)}`}</span></div>
                                {((fetchedOrder?.paymentMethod || data.paymentMethod) === 'cod' || Number((fetchedOrder?.codCharge ?? data.codCharge) || 0) > 0) ? (
                                    <div className="flex justify-between text-brand-muted"><span>COD Fee</span><span className="font-semibold">₹{Number((fetchedOrder?.codCharge ?? data.codCharge) || 0).toFixed(2)}</span></div>
                                ) : null}
                                <div className="border-t pt-2 flex justify-between text-brand-ink"><span className="font-semibold">Total</span><span className="font-extrabold">₹{Number((fetchedOrder?.total ?? data.total) || 0).toFixed(2)}</span></div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default SummaryPage;
