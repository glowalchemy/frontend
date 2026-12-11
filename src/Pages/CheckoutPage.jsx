import React, { useMemo, useState, useEffect, useRef } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useCart } from '../context/CartContext';
import { useAuth } from '../context/AuthContext';
import { useContentSettings } from '../context/ContentSettingsContext';
import { apiClient } from '../api/client';
import { FaArrowLeft } from 'react-icons/fa';
import { FiShoppingCart, FiUser, FiCheck, FiMapPin } from 'react-icons/fi';
import { trackInitiateCheckout } from '../utils/metaPixelSdk';
import { resolveCartOrOrderItemImage } from '../utils/productImage';
import { createDirectUpiOrder } from '../api/payments';
import DirectUpiModal from '../components/DirectUpiModal';

const CheckoutPage = () => {
    const { items, fetchCart, clearCart, loading: cartLoading, isHydrated } = useCart();
    const { user } = useAuth();
    const { settings } = useContentSettings();
    const location = useLocation();
    const navigate = useNavigate();

    const buyNowItems = useMemo(() => {
        try {
            const raw = sessionStorage.getItem('buy_now');
            if (!raw) return [];
            const parsed = JSON.parse(raw);
            const list = Array.isArray(parsed?.items) ? parsed.items : [];
            return list.filter((it) => {
                if (!it || typeof it !== 'object') return false;
                const pid = it?.product?._id || it?.product || it?._id || it?.productId;
                return Boolean(pid);
            });
        } catch (_e) {
            return [];
        }
    }, []);

    const isBuyNowMode = useMemo(() => {
        try {
            const sp = new URLSearchParams(location.search || '');
            return sp.get('mode') === 'buynow' && buyNowItems.length > 0;
        } catch (_e) {
            return buyNowItems.length > 0;
        }
    }, [location.search, buyNowItems.length]);

    const userKey = useMemo(() => {
        const uid = user?._id || user?.id || user?.userId;
        return uid ? String(uid) : 'guest';
    }, [user]);

    const storageKey = useMemo(() => `addresses_${userKey}`, [userKey]);

    const normalizedCartItems = useMemo(() => (
        Array.isArray(items)
            ? items.filter((it) => {
                if (!it || typeof it !== 'object') return false;
                const pid = it?.product?._id || it?.product || it?._id || it?.productId;
                return Boolean(pid);
            })
            : []
    ), [items]);

    const normalizedItems = useMemo(
        () => (isBuyNowMode ? buyNowItems : normalizedCartItems),
        [isBuyNowMode, buyNowItems, normalizedCartItems],
    );

    const [paymentMethodsState, setPaymentMethodsState] = useState({
        loading: true,
        directUpiEnabled: false,
        phonepeEnabled: false,
        error: '',
    });
    const [directUpiSession, setDirectUpiSession] = useState(null);

    useEffect(() => {
        let cancelled = false;
        const loadMethods = async () => {
            try {
                const resp = await apiClient.get('/payments/methods');
                const list = Array.isArray(resp?.data?.data) ? resp.data.data : [];
                const directUpi = list.find((m) => m?.id === 'direct_upi' || m?.type === 'direct_upi');
                const phonepe = list.find((m) => m?.id === 'phonepe' || m?.type === 'phonepe');
                if (!cancelled) {
                    setPaymentMethodsState({
                        loading: false,
                        directUpiEnabled: Boolean(directUpi?.enabled),
                        phonepeEnabled: Boolean(phonepe?.enabled),
                        error: '',
                    });
                }
            } catch (_e) {
                if (!cancelled) {
                    setPaymentMethodsState({
                        loading: false,
                        directUpiEnabled: false,
                        phonepeEnabled: false,
                        error: 'Unable to verify online payment availability.',
                    });
                }
            }
        };
        loadMethods();
        return () => { cancelled = true; };
    }, []);

    const [loading, setLoading] = useState(false);

    // Double-submit guard. `loading` disables the buttons only on the next
    // render, so two fast clicks (or a double Enter) could otherwise create two
    // orders and two Shiprocket shipments. This ref blocks re-entry immediately.
    const submitLockRef = useRef(false);
    const orderPlacedRef = useRef(false);

    // Stable id for this checkout attempt: the backend returns the order it
    // already created instead of creating a duplicate when the same id arrives
    // again (retry after a timeout, refresh, etc.).
    const clientRequestIdRef = useRef('');
    if (!clientRequestIdRef.current) {
        const randomPart = (typeof crypto !== 'undefined' && crypto.randomUUID)
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        clientRequestIdRef.current = `checkout_${randomPart}`;
    }
    const [error, setError] = useState('');

    const [savedAddresses, setSavedAddresses] = useState([]);
    const [selectedAddressId, setSelectedAddressId] = useState('');
    const [isAddingNew, setIsAddingNew] = useState(false);

    const [formData, setFormData] = useState({
        // Customer info
        firstName: user?.firstName || '',
        lastName: user?.lastName || '',
        email: user?.email || '',
        phone: user?.phone || '',

        // Address
        addressLine1: '',
        addressLine2: '',
        city: '',
        state: '',
        postalCode: '',
        country: 'India',

        // Payment
        // Empty default: the effect below auto-selects the first enabled
        // method once /payments/methods resolves, so a disabled gateway can
        // never appear pre-selected.
        paymentMethod: '',
    });

    // Pincode serviceability check (Shiprocket-backed, server-side).
    const [pincodeCheck, setPincodeCheck] = useState({ status: 'idle', serviceable: null, message: '', etaDays: null, codAvailable: null });

    const effectivePincode = useMemo(() => {
        if (isAddingNew) return String(formData.postalCode || '').trim();
        const selected = savedAddresses.find((a) => a.id === selectedAddressId);
        return String(selected?.postalCode || '').trim();
    }, [isAddingNew, formData.postalCode, savedAddresses, selectedAddressId]);

    const checkItemsPayload = useMemo(() => normalizedItems.map((it) => {
        const p = it?.product || {};
        const productId = p?._id || it?.productId || it?.product || it?._id;
        return productId ? { productId: String(productId), quantity: Number(it?.quantity ?? 1) || 1 } : null;
    }).filter(Boolean), [normalizedItems]);

    const checkItemsKey = useMemo(() => JSON.stringify(checkItemsPayload), [checkItemsPayload]);

    useEffect(() => {
        const pincode = String(effectivePincode || '').replace(/\D/g, '');
        if (pincode.length !== 6) {
            setPincodeCheck((prev) => (
                prev.status === 'idle' && prev.serviceable === null
                    ? prev
                    : { status: 'idle', serviceable: null, message: '', etaDays: null, codAvailable: null }
            ));
            return undefined;
        }
        let cancelled = false;
        setPincodeCheck((prev) => (prev.status === 'checking' ? prev : { ...prev, status: 'checking' }));
        const t = setTimeout(async () => {
            try {
                const resp = await apiClient.post('/shipping/check', {
                    pincode,
                    paymentMethod: formData.paymentMethod === 'cod' ? 'cod' : 'prepaid',
                    items: checkItemsPayload,
                }, { timeout: 8000 });
                const d = resp?.data?.data || {};
                if (cancelled) return;
                setPincodeCheck({
                    status: 'done',
                    serviceable: d.serviceable ?? null,
                    message: String(d.message || ''),
                    etaDays: d.estimatedDeliveryDays ?? null,
                    codAvailable: d.codAvailable ?? null,
                });
            } catch (_e) {
                if (!cancelled) {
                    setPincodeCheck({ status: 'done', serviceable: null, message: '', etaDays: null, codAvailable: null });
                }
            }
        }, 600);
        return () => { cancelled = true; clearTimeout(t); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [effectivePincode, formData.paymentMethod, checkItemsKey]);

    const isCodEligible = useMemo(() => {
        if (!Array.isArray(normalizedItems) || normalizedItems.length === 0) return false;
        const globalEnabled = settings?.enableCod !== false;
        if (!globalEnabled) return false;
        return normalizedItems.every((it) => {
            const p = it?.product || {};
            const codEnabled = typeof p?.codAvailable === 'boolean' ? p.codAvailable : Boolean(p?.management?.shipping?.codAvailable);
            return Boolean(codEnabled);
        });
    }, [normalizedItems, settings?.enableCod]);

    const isDirectUpiEnabled = paymentMethodsState.directUpiEnabled;
    const isPhonePeEnabled = paymentMethodsState.phonepeEnabled;
    const hasAnyPaymentMethod = isDirectUpiEnabled || isPhonePeEnabled || isCodEligible;

    useEffect(() => {
        if (paymentMethodsState.loading) return;
        setFormData((prev) => {
            if (prev.paymentMethod === 'direct_upi' && !isDirectUpiEnabled) {
                return { ...prev, paymentMethod: isPhonePeEnabled ? 'phonepe' : (isCodEligible ? 'cod' : '') };
            }
            if (prev.paymentMethod === 'phonepe' && !isPhonePeEnabled) {
                return { ...prev, paymentMethod: isDirectUpiEnabled ? 'direct_upi' : (isCodEligible ? 'cod' : '') };
            }
            if (prev.paymentMethod === 'cod' && !isCodEligible) {
                return { ...prev, paymentMethod: isDirectUpiEnabled ? 'direct_upi' : (isPhonePeEnabled ? 'phonepe' : '') };
            }
            if (!prev.paymentMethod) {
                if (isDirectUpiEnabled) return { ...prev, paymentMethod: 'direct_upi' };
                if (isPhonePeEnabled) return { ...prev, paymentMethod: 'phonepe' };
                if (isCodEligible) return { ...prev, paymentMethod: 'cod' };
            }
            return prev;
        });
    }, [paymentMethodsState.loading, isDirectUpiEnabled, isPhonePeEnabled, isCodEligible]);

    useEffect(() => {
        try {
            const raw = localStorage.getItem(storageKey);
            const list = raw ? JSON.parse(raw) : [];
            const safe = Array.isArray(list) ? list.filter((a) => a && typeof a === 'object' && a.id) : [];
            setSavedAddresses(safe);
            const def = safe.find((a) => a.isDefault);
            const initialId = def?.id || safe[0]?.id || '';
            setSelectedAddressId(initialId);
            setIsAddingNew(safe.length === 0);
        } catch (_e) {
            setSavedAddresses([]);
            setSelectedAddressId('');
            setIsAddingNew(true);
        }
    }, [storageKey]);

    useEffect(() => {
        if (!user) {
            const back = `${location.pathname}${location.search}`;
            navigate(`/login?redirect=${encodeURIComponent(back)}`, { replace: true });
            return;
        }

        if (orderPlacedRef.current) return;
        if (!isBuyNowMode && (!isHydrated || cartLoading)) {
            return;
        }

        if (normalizedItems.length === 0) {
            navigate('/cart');
            return;
        }
    }, [user, normalizedItems.length, navigate, location.pathname, location.search, isBuyNowMode, isHydrated, cartLoading]);

    // Fetch fresh cart data on load to ensure shipping fields are populated
    useEffect(() => {
        if (user && !isBuyNowMode) {
            fetchCart();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [user, isBuyNowMode]);

    // Meta Pixel: Track InitiateCheckout once per logical checkout load after hydration
    const hasTrackedInitiateCheckoutRef = useRef(false);
    useEffect(() => {
        if (hasTrackedInitiateCheckoutRef.current) return;
        if (!isBuyNowMode && (!isHydrated || cartLoading)) return;
        if (normalizedItems.length === 0) return;

        hasTrackedInitiateCheckoutRef.current = true;
        try {
            const totalValue = normalizedItems.reduce((sum, it) => {
                const qty = Number(it?.quantity ?? 1) || 1;
                const price = Number(it?.price ?? it?.product?.price ?? 0) || 0;
                return sum + price * qty;
            }, 0);
            trackInitiateCheckout(
                { items: normalizedItems, totalValue },
                {
                    email: user?.email || formData.email,
                    phone: user?.phone || formData.phone,
                    firstName: user?.firstName || formData.firstName,
                    lastName: user?.lastName || formData.lastName,
                },
            );
        } catch (_e) {
            // Analytics failures must never block checkout
        }
    }, [normalizedItems, isBuyNowMode, isHydrated, cartLoading, user, formData.email, formData.phone, formData.firstName, formData.lastName]);

    const handleChange = (e) => {
        setFormData({
            ...formData,
            [e.target.name]: e.target.value,
        });
    };

    const TAX_RATE = Number(import.meta.env.VITE_TAX_RATE ?? 0.18);
    const roundMoney = (v) => Math.round((Number(v ?? 0) || 0) * 100) / 100;

    const computeSubtotal = (cartItems) => {
        if (!Array.isArray(cartItems) || cartItems.length === 0) return 0;
        return cartItems.reduce((sum, item) => {
            const qty = Number(item?.quantity ?? 0) || 0;
            const price = Number(item?.price ?? item?.product?.price ?? 0) || 0;
            return sum + price * qty;
        }, 0);
    };

    const computeShipping = (cartItems) => {
        const minBase = 4.99;
        if (!Array.isArray(cartItems) || cartItems.length === 0) return 0;

        let totalShipping = 0;
        const processedProductIds = new Set(); // Track products with flat shipping

        for (const item of cartItems) {
            const qty = Number(item?.quantity ?? 0) || 0;
            const p = item?.product || {};
            const productId = p?._id;
            const free = typeof p?.freeShipping === 'boolean' ? p.freeShipping : Boolean(p?.management?.shipping?.freeShipping);
            if (free) continue;

            // Check for custom flat shipping charge (handle explicit 0 correctly)
            const topLevelCharge = Number(p?.shippingCharge ?? 0);
            const mgmtCharge = Number(p?.management?.shipping?.shippingCharge ?? 0);
            const customShippingCharge = topLevelCharge > 0 ? topLevelCharge : (mgmtCharge > 0 ? mgmtCharge : 0);
            if (customShippingCharge > 0) {
                // Flat shipping - apply once per product type, not per unit
                // Only add if we haven't processed this product yet
                if (productId && !processedProductIds.has(productId)) {
                    totalShipping += customShippingCharge;
                    processedProductIds.add(productId);
                }
                continue;
            }

            // Calculate based on weight/dimensions (per unit)
            const weightKg = Number(p?.weight ?? p?.management?.shipping?.weightKg ?? 0) || 0;
            const dims = p?.dimensions ?? p?.management?.shipping?.dimensionsCm ?? { length: 0, width: 0, height: 0 };
            const length = Number(dims?.length ?? 0) || 0;
            const width = Number(dims?.width ?? 0) || 0;
            const height = Number(dims?.height ?? 0) || 0;
            const volumetric = (length * width * height) / 5000;
            const chargeable = Math.max(weightKg, volumetric);
            const costPerItem = Math.max(minBase, chargeable * 1.2);
            totalShipping += costPerItem * qty;
        }

        return totalShipping;
    };

    const SHIPPING_AMOUNT = roundMoney(computeShipping(normalizedItems));
    const subtotalAmount = roundMoney(computeSubtotal(normalizedItems));
    const taxAmount = roundMoney(subtotalAmount * TAX_RATE);
    const codChargeTotal = Array.isArray(normalizedItems) ? roundMoney(normalizedItems.reduce((sum, item) => {
        const p = item?.product;
        const codEnabled = typeof p?.codAvailable === 'boolean' ? p.codAvailable : Boolean(p?.management?.shipping?.codAvailable);
        if (!codEnabled) return sum;
        const charge = Number(p?.codCharge ?? p?.management?.shipping?.codCharge ?? 0) || 0;
        const qty = Number(item?.quantity ?? 0) || 0;
        return sum + charge * qty;
    }, 0)) : 0;

    const rawPayableAmount = roundMoney(
        subtotalAmount + SHIPPING_AMOUNT + taxAmount + (formData.paymentMethod === 'cod' ? codChargeTotal : 0)
    );
    const payableAmount = rawPayableAmount;

    const customerName = `${formData.firstName || ''} ${formData.lastName || ''}`.trim();

    const saveAddress = () => {
        setError('');

        if (!formData.addressLine1 || !formData.city || !formData.state || !formData.postalCode) {
            setError('Please fill in all required address fields');
            return;
        }

        const newId = `addr_${Date.now()}_${Math.random().toString(16).slice(2)}`;
        const next = [
            {
                id: newId,
                isDefault: savedAddresses.length === 0,
                name: customerName,
                phone: formData.phone,
                line1: formData.addressLine1,
                line2: formData.addressLine2,
                city: formData.city,
                state: formData.state,
                postalCode: formData.postalCode,
                country: formData.country,
            },
            ...savedAddresses,
        ];
        setSavedAddresses(next);
        setSelectedAddressId(newId);
        setIsAddingNew(false);
        try {
            localStorage.setItem(storageKey, JSON.stringify(next));
        } catch (_e) {
            // ignore
        }
    };

    const goToPayment = async () => {
        setError('');

        // Hard guards: never submit an empty cart or a zero/invalid order.
        if (!Array.isArray(normalizedItems) || normalizedItems.length === 0) {
            setError('Your cart is empty. Please add items before checkout.');
            navigate('/cart');
            return;
        }
        if (!(Number(payableAmount) > 0) || !Number.isFinite(Number(payableAmount))) {
            setError('Order total is invalid. Please review your cart and try again.');
            return;
        }
        if (!formData.paymentMethod) {
            setError('Please select a payment method.');
            return;
        }

        const selected = savedAddresses.find((a) => a.id === selectedAddressId);
        if (!selected) {
            setError('Please select an address');
            return;
        }

        // Block checkout when the pincode is confirmed non-serviceable.
        if (pincodeCheck.serviceable === false) {
            setError(pincodeCheck.message || 'Delivery is not available to this pincode. Please choose a different address.');
            return;
        }
        // COD specifically requires COD-capable serviceability when known.
        if (formData.paymentMethod === 'cod' && pincodeCheck.codAvailable === false) {
            setError('Cash on Delivery is not available for this pincode. Please choose online payment.');
            return;
        }

        try {
            localStorage.setItem('last_checkout_mode', isBuyNowMode ? 'buynow' : 'cart');
        } catch (_e) {
            // ignore
        }

        // Track which products have flat shipping to avoid duplication
        const flatShippingProductIds = new Set();

        const orderItems = normalizedItems
            .map((it) => {
                const p = it?.product || {};
                const productId = p?._id || it?.productId || it?.product || it?._id;
                const name = p?.name || it?.name;
                const price = Number(it?.price ?? p?.price ?? 0) || 0;
                const quantity = Number(it?.quantity ?? 0) || 0;
                if (!productId || !name || !price || !quantity) return null;

                // Calculate per-product shipping charge
                const free = typeof p?.freeShipping === 'boolean' ? p.freeShipping : Boolean(p?.management?.shipping?.freeShipping);
                let shippingCharge = 0;
                let isFlatShipping = false;

                if (!free) {
                    // Check for custom shipping (handle explicit 0 correctly)
                    const topLevelCharge = Number(p?.shippingCharge ?? 0);
                    const mgmtCharge = Number(p?.management?.shipping?.shippingCharge ?? 0);
                    const customShipping = topLevelCharge > 0 ? topLevelCharge : (mgmtCharge > 0 ? mgmtCharge : 0);
                    if (customShipping > 0) {
                        // Custom flat shipping - only apply once per product type
                        if (!flatShippingProductIds.has(productId)) {
                            shippingCharge = customShipping;
                            flatShippingProductIds.add(productId);
                            isFlatShipping = true;
                        } else {
                            // Same product already counted for flat shipping
                            shippingCharge = 0;
                            isFlatShipping = true;
                        }
                    } else {
                        // Calculate based on weight/dimensions (per unit)
                        const weightKg = Number(p?.weight ?? p?.management?.shipping?.weightKg ?? 0) || 0;
                        const dims = p?.dimensions ?? p?.management?.shipping?.dimensionsCm ?? { length: 0, width: 0, height: 0 };
                        const length = Number(dims?.length ?? 0) || 0;
                        const width = Number(dims?.width ?? 0) || 0;
                        const height = Number(dims?.height ?? 0) || 0;
                        const volumetric = (length * width * height) / 5000;
                        const chargeable = Math.max(weightKg, volumetric);
                        shippingCharge = Math.max(4.99, chargeable * 1.2);
                        isFlatShipping = false;
                    }
                }

                return {
                    productId: String(productId),
                    name: String(name),
                    price,
                    quantity,
                    selectedSize: it?.selectedSize || it?.size || '',
                    selectedColor: it?.selectedColor || it?.color || '',
                    selectedImage: resolveCartOrOrderItemImage(it),
                    shippingCharge: Math.round(shippingCharge * 100) / 100,
                    isFlatShipping,
                };
            })
            .filter(Boolean);

        if (!orderItems.length) {
            setError('Invalid order items. Please go back and try again.');
            return;
        }

        const customer = {
            name: selected?.name || customerName,
            email: formData.email,
            phone: selected?.phone || formData.phone,
        };

        const address = {
            line1: selected?.line1 || '',
            line2: selected?.line2 || '',
            city: selected?.city || '',
            state: selected?.state || '',
            postalCode: selected?.postalCode || '',
            country: selected?.country || 'India',
        };

        if (formData.paymentMethod === 'cod') {
            if (!isCodEligible) {
                setError('Cash on Delivery is not available for one or more items in your cart.');
                return;
            }

            if (submitLockRef.current) return;
            submitLockRef.current = true;
            setLoading(true);
            try {
                try { await fetchCart(); } catch (_e) {}

                const resp = await apiClient.post('/orders/cod', {
                    clientRequestId: clientRequestIdRef.current,
                    currency: 'INR',
                    subtotal: subtotalAmount,
                    shipping: SHIPPING_AMOUNT,
                    tax: taxAmount,
                    codCharge: codChargeTotal,
                    total: payableAmount,
                    paymentMethod: 'cod',
                    items: orderItems,
                    customer,
                    address,
                });

                const data = resp?.data;
                if (!data?.success) {
                    throw new Error(data?.message || data?.error || 'Failed to place COD order');
                }

                orderPlacedRef.current = true;
                if (isBuyNowMode) {
                    try { sessionStorage.removeItem('buy_now'); } catch (_e2) {}
                }

                navigate('/summary', {
                    replace: true,
                    state: {
                        orderId: String(data?.id || ''),
                        orderNumber: String(data?.orderNumber || ''),
                        items: normalizedItems,
                        subtotal: subtotalAmount,
                        shipping: SHIPPING_AMOUNT,
                        tax: taxAmount,
                        codCharge: codChargeTotal,
                        total: payableAmount,
                        paymentMethod: 'cod',
                        customer,
                        address,
                    },
                });
                return;
            } catch (e) {
                const msg = e?.response?.data?.message || e?.response?.data?.error || e?.message || 'Failed to place COD order';
                setError(String(msg));
                return;
            } finally {
                submitLockRef.current = false;
                setLoading(false);
            }
        }

        if (formData.paymentMethod === 'direct_upi') {
            if (!isDirectUpiEnabled) {
                setError('Direct UPI payment is currently unavailable.');
                return;
            }
            if (submitLockRef.current) return;
            submitLockRef.current = true;
            setLoading(true);
            try {
                try { await fetchCart(); } catch (_e) {}

                const resp = await createDirectUpiOrder({
                    idempotencyKey: clientRequestIdRef.current,
                    currency: 'INR',
                    orderData: {
                        currency: 'INR',
                        subtotal: subtotalAmount,
                        shipping: SHIPPING_AMOUNT,
                        tax: taxAmount,
                        codCharge: 0,
                        total: payableAmount,
                        paymentMethod: 'direct_upi',
                        items: orderItems,
                        customer,
                        address,
                    },
                });
                if (!resp?.success || !resp?.paymentId) {
                    throw new Error(resp?.message || 'Failed to initialize Direct UPI payment');
                }
                try {
                    localStorage.setItem('lastDirectUpiPaymentId', String(resp.paymentId));
                } catch (_e) {}
                setDirectUpiSession({
                    ...resp,
                    customer,
                    address,
                });
                return;
            } catch (e) {
                const msg = e?.response?.data?.message || e?.message || 'Unable to initialize Direct UPI payment.';
                setError(String(msg));
                return;
            } finally {
                submitLockRef.current = false;
                setLoading(false);
            }
        }

        if (!isPhonePeEnabled) {
            setError(
                isCodEligible
                    ? 'Online payment is currently unavailable. Please select Cash on Delivery.'
                    : 'No payment methods are currently available for this order.'
            );
            return;
        }

        const orderData = {
            currency: 'INR',
            subtotal: subtotalAmount,
            shipping: SHIPPING_AMOUNT,
            tax: taxAmount,
            codCharge: 0,
            total: payableAmount,
            paymentMethod: 'phonepe',
            items: orderItems,
            customer,
            address,
        };

        const amountRupees = Math.round(Number(payableAmount ?? orderData.total ?? 0) || 0);
        if (!amountRupees || amountRupees <= 0) {
            setError('Invalid amount');
            return;
        }

        const returnUrl = `${window.location.origin}/summary`;

        if (submitLockRef.current) return;
        submitLockRef.current = true;
        setLoading(true);
        try {
            try { await fetchCart(); } catch (_e) {}

            const resp = await apiClient.post('/payments/create-order', {
                amount: amountRupees,
                currency: 'INR',
                provider: 'phonepe',
                orderData,
                returnUrl,
            });

            const data = resp?.data;
            const nextUrl = data?.nextAction?.url;
            if (!nextUrl) {
                throw new Error(data?.message || data?.error || 'PhonePe initiation failed');
            }

            if (isBuyNowMode) {
                try { sessionStorage.removeItem('buy_now'); } catch (_e2) {}
            }

            try {
                localStorage.setItem('lastPaymentProviderOrderId', String(data?.providerOrderId || ''));
                localStorage.setItem('lastPaymentId', String(data?.paymentId || ''));
                localStorage.setItem('lastOrderId', String(data?.orderId || ''));
            } catch (_e) {
                // ignore
            }

            window.location.assign(String(nextUrl));
        } catch (e) {
            if (e?.response?.status === 503) {
                setPaymentMethodsState((prev) => ({ ...prev, phonepeEnabled: false }));
            }
            const msg = e?.response?.data?.message || e?.response?.data?.error || e?.message || 'Online payment is currently unavailable. Please try again or use Cash on Delivery.';
            setError(String(msg));
        } finally {
            submitLockRef.current = false;
            setLoading(false);
        }
    };

    // Show loading while cart data is syncing from server (not for buy now mode)
    if (!isBuyNowMode && cartLoading) {
        return (
            <div className="min-h-screen bg-glowalchemy-ivory py-8 px-4 flex items-center justify-center">
                <div className="text-center">
                    <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-glowalchemy-terracotta mx-auto mb-4"></div>
                    <p className="text-glowalchemy-warm-gray">Loading cart...</p>
                </div>
            </div>
        );
    }

    return (
        <div className="min-h-screen bg-glowalchemy-ivory py-8 px-4 sm:px-6 lg:px-8">
            <div className="max-w-7xl mx-auto">
                <div className="py-4 sm:py-8 overflow-x-hidden pb-24 sm:pb-0">
                    <div className="sm:hidden flex items-center justify-between mb-3">
                        <button
                            type="button"
                            onClick={() => navigate(-1)}
                            className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-glowalchemy-white border border-glowalchemy-sand"
                        >
                            <FaArrowLeft className="text-glowalchemy-charcoal" />
                        </button>
                        <div className="text-[18px] font-bold text-glowalchemy-charcoal">Delivery Address</div>
                        <div className="flex items-center gap-2">
                            <Link to="/profile" className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-glowalchemy-white border border-glowalchemy-sand">
                                <FiUser className="text-glowalchemy-charcoal" />
                            </Link>
                            <Link to="/cart" className="relative inline-flex items-center justify-center w-10 h-10 rounded-full bg-glowalchemy-white border border-glowalchemy-sand">
                                <FiShoppingCart className="text-glowalchemy-charcoal" />
                                <span className="absolute -top-2 -right-2 w-5 h-5 rounded-full bg-glowalchemy-terracotta text-white text-[11px] font-bold flex items-center justify-center">
                                    {normalizedItems.reduce((sum, item) => sum + (Number(item?.quantity ?? 0) || 0), 0)}
                                </span>
                            </Link>
                        </div>

                    </div>

                    <div className="sm:hidden mb-3">
                        <div className="bg-glowalchemy-white border border-glowalchemy-sand rounded-lg px-3 py-2.5">
                            <div className="flex items-center justify-between text-[10px]">
                                <div className="flex items-center gap-2 text-glowalchemy-terracotta">
                                    <div className="w-5 h-5 rounded-full flex items-center justify-center bg-glowalchemy-terracotta text-white">
                                        <FiCheck className="w-4 h-4" />
                                    </div>
                                    <span className="font-semibold">Cart</span>
                                </div>
                                <div className="flex-1 h-[2px] mx-1.5 bg-glowalchemy-sand" />
                                <div className="flex items-center gap-1.5 text-glowalchemy-terracotta">
                                    <div className="w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold bg-glowalchemy-terracotta text-white">2</div>
                                    <span className="font-semibold">Address</span>
                                </div>
                                <div className="flex-1 h-[2px] mx-1.5 bg-brand-line" />
                                <div className="flex items-center gap-1.5 text-brand-muted">
                                    <div className="w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold bg-brand-line">3</div>
                                    <span className="font-semibold">Payment</span>
                                </div>
                                <div className="flex-1 h-[2px] mx-1.5 bg-brand-line" />
                                <div className="flex items-center gap-1.5 text-brand-muted">
                                    <div className="w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold bg-brand-line">4</div>
                                    <span className="font-semibold">Summary</span>
                                </div>
                            </div>
                        </div>
                    </div>

                    <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 sm:gap-6 lg:gap-8 min-w-0">
                        <div className="lg:col-span-2 min-w-0">
                            {isAddingNew ? (
                                <div className="bg-white rounded-2xl border border-glowalchemy-sand p-6 shadow-sm">
                                    <div className="text-[15px] font-bold text-glowalchemy-charcoal">Add Delivery Address</div>
                                    <div className="mt-4 space-y-4">
                                        <div className="grid grid-cols-2 gap-3">
                                            <div>
                                                <label className="block text-[12px] font-semibold text-glowalchemy-charcoal">Full Name</label>
                                                <input
                                                    type="text"
                                                    name="firstName"
                                                    value={formData.firstName}
                                                    onChange={handleChange}
                                                    placeholder="Full name"
                                                    className="mt-1 block w-full border border-glowalchemy-sand rounded-xl px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-glowalchemy-sand focus:border-glowalchemy-terracotta"
                                                />
                                            </div>
                                            <div>
                                                <label className="block text-[12px] font-semibold text-glowalchemy-charcoal">Phone Number</label>
                                                <input
                                                    type="tel"
                                                    name="phone"
                                                    value={formData.phone}
                                                    onChange={handleChange}
                                                    placeholder="10-digit mobile"
                                                    className="mt-1 block w-full border border-glowalchemy-sand rounded-xl px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-glowalchemy-sand focus:border-glowalchemy-terracotta"
                                                />
                                            </div>
                                        </div>

                                        <div>
                                            <label className="block text-[12px] font-semibold text-glowalchemy-charcoal">Address</label>
                                            <input
                                                type="text"
                                                name="addressLine1"
                                                value={formData.addressLine1}
                                                onChange={handleChange}
                                                placeholder="House no., Street, Area"
                                                className="mt-1 block w-full border border-glowalchemy-sand rounded-lg px-3 py-2 text-[13px] focus:outline-none focus:ring-2 focus:ring-brand-primary/20 focus:border-[var(--color-primary)]"
                                            />
                                        </div>

                                        <div className="grid grid-cols-2 gap-3">
                                            <div>
                                                <label className="block text-[12px] font-semibold text-glowalchemy-charcoal">City</label>
                                                <input
                                                    type="text"
                                                    name="city"
                                                    value={formData.city}
                                                    onChange={handleChange}
                                                    className="mt-1 block w-full border border-glowalchemy-sand rounded-xl px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-glowalchemy-sand focus:border-glowalchemy-terracotta"
                                                />
                                            </div>
                                            <div>
                                                <label className="block text-[12px] font-semibold text-glowalchemy-charcoal">State</label>
                                                <input
                                                    type="text"
                                                    name="state"
                                                    value={formData.state}
                                                    onChange={handleChange}
                                                    className="mt-1 block w-full border border-glowalchemy-sand rounded-xl px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-glowalchemy-sand focus:border-glowalchemy-terracotta"
                                                />
                                            </div>
                                        </div>

                                        <div>
                                            <label className="block text-[12px] font-semibold text-glowalchemy-charcoal">Pincode</label>
                                            <input
                                                type="text"
                                                name="postalCode"
                                                value={formData.postalCode}
                                                onChange={handleChange}
                                                placeholder="6-digit pincode"
                                                className="mt-1 block w-full border border-glowalchemy-sand rounded-lg px-3 py-2 text-[13px] focus:outline-none focus:ring-2 focus:ring-brand-primary/20 focus:border-[var(--color-primary)]"
                                            />
                                        </div>

                                        {error ? (
                                            <div className="bg-red-50 border border-red-200 text-red-600 px-3 py-2 rounded-lg text-[13px]">{error}</div>
                                        ) : null}

                                        <button
                                            type="button"
                                            onClick={saveAddress}
                                            className="w-full h-11 rounded-xl bg-glowalchemy-terracotta text-white text-sm font-extrabold"
                                        >
                                            Save Address
                                        </button>
                                    </div>
                                </div>
                            ) : (
                                <div className="space-y-3">
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setIsAddingNew(true);
                                            setError('');
                                        }}
                                        className="w-full h-12 rounded-xl bg-white border border-glowalchemy-sand text-[14px] font-semibold text-glowalchemy-charcoal hover:bg-glowalchemy-ivory transition-colors"
                                    >
                                        + Add New Address
                                    </button>

                                    {savedAddresses.map((addr) => {
                                        const active = addr.id === selectedAddressId;
                                        return (
                                            <button
                                                key={addr.id}
                                                type="button"
                                                onClick={() => setSelectedAddressId(addr.id)}
                                                className={`w-full text-left rounded-xl border p-4 transition ${active ? 'border-glowalchemy-terracotta ring-1 ring-glowalchemy-terracotta/30 bg-glowalchemy-ivory' : 'border-glowalchemy-sand bg-white hover:border-glowalchemy-warm-gray'}`}
                                            >
                                                <div className="flex items-start gap-3">
                                                    <div className={`mt-0.5 w-6 h-6 rounded-full flex items-center justify-center ${active ? 'bg-glowalchemy-terracotta text-white' : 'bg-white border border-glowalchemy-sand text-transparent'}`}>
                                                        <FiCheck className="w-4 h-4" />
                                                    </div>
                                                    <div className="min-w-0">
                                                        <div className="flex items-center gap-2">
                                                            <FiMapPin className="text-brand-muted" />
                                                            <div className="text-[14px] font-bold text-glowalchemy-charcoal truncate">{addr.name || customerName || 'Address'}</div>
                                                            {addr.isDefault ? (
                                                                <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-glowalchemy-sand text-glowalchemy-charcoal">Default</span>
                                                            ) : null}
                                                        </div>
                                                        {addr.phone ? (<div className="text-[13px] text-glowalchemy-warm-gray mt-1">{addr.phone}</div>) : null}
                                                        <div className="text-[13px] text-glowalchemy-charcoal mt-1 leading-5">
                                                            <div>{addr.line1}{addr.line2 ? `, ${addr.line2}` : ''}</div>
                                                            <div>{addr.city}{addr.state ? `, ${addr.state}` : ''}{addr.postalCode ? ` - ${addr.postalCode}` : ''}</div>
                                                        </div>
                                                    </div>
                                                </div>
                                            </button>
                                        );
                                    })}

                                    {error ? (
                                        <div className="bg-red-50 border border-red-200 text-red-600 px-3 py-2 rounded-lg text-[13px]">{error}</div>
                                    ) : null}
                                </div>
                            )}

                            {/* Delivery availability for selected pincode */}
                            {pincodeCheck.status === 'checking' ? (
                                <div className="mt-4 text-[12px] text-glowalchemy-warm-gray">Checking delivery availability…</div>
                            ) : pincodeCheck.status === 'done' && pincodeCheck.serviceable === false ? (
                                <div className="mt-4 bg-red-50 border border-red-200 text-red-600 px-3 py-2 rounded-lg text-[13px]">
                                    Delivery is not available to pincode {effectivePincode}. Please choose a different address.
                                </div>
                            ) : pincodeCheck.status === 'done' && pincodeCheck.serviceable === true ? (
                                <div className="mt-4 bg-green-50 border border-green-200 text-green-700 px-3 py-2 rounded-lg text-[13px]">
                                    Delivery available{pincodeCheck.etaDays ? ` · est. ${pincodeCheck.etaDays} day${pincodeCheck.etaDays > 1 ? 's' : ''}` : ''}
                                    {formData.paymentMethod === 'cod' && pincodeCheck.codAvailable === false ? ' · COD not available for this pincode' : ''}
                                </div>
                            ) : pincodeCheck.status === 'done' && pincodeCheck.serviceable === null ? (
                                <div className="mt-4 bg-glowalchemy-ivory border border-glowalchemy-sand text-glowalchemy-warm-gray px-3 py-2 rounded-lg text-[12px]">
                                    {pincodeCheck.message || 'Delivery serviceability check is currently unavailable; you can still proceed with your order.'}
                                </div>
                            ) : null}

                            {/* Payment Method - Moved to bottom after address */}
                            <div className="mt-6">
                                <div className="text-[14px] sm:text-[15px] font-bold text-glowalchemy-charcoal mb-3">Payment Method</div>
                                
                                <div className="flex flex-col gap-2.5 sm:gap-3">
                                    {/* Direct UPI Payment Option */}
                                    {isDirectUpiEnabled && (
                                        <button
                                            type="button"
                                            onClick={() => setFormData((prev) => ({ ...prev, paymentMethod: 'direct_upi' }))}
                                            className={`w-full flex items-center gap-3 p-3 sm:p-4 rounded-[10px] border transition-all duration-200 ${formData.paymentMethod === 'direct_upi' ? 'border-[var(--color-primary)] bg-[var(--color-surface-muted)] ring-1 ring-brand-primary/20' : 'border-glowalchemy-sand bg-glowalchemy-white hover:border-brand-line'}`}
                                        >
                                            <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-lg bg-glowalchemy-terracotta flex items-center justify-center flex-shrink-0 text-white font-bold text-sm">
                                                UPI
                                            </div>
                                            <div className="flex-1 min-w-0 text-left">
                                                <div className="text-[13px] sm:text-[14px] font-bold text-glowalchemy-charcoal">Pay using UPI</div>
                                                <div className="text-[11px] sm:text-[12px] text-brand-muted mt-0.5">Google Pay, PhonePe App, Paytm, BHIM</div>
                                            </div>
                                            <div className={`w-5 h-5 sm:w-5 sm:h-5 rounded-full border-2 flex items-center justify-center flex-shrink-0 ${formData.paymentMethod === 'direct_upi' ? 'border-[var(--color-primary)] bg-glowalchemy-terracotta' : 'border-brand-line'}`}>
                                                {formData.paymentMethod === 'direct_upi' && (
                                                    <svg className="w-3 h-3 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
                                                    </svg>
                                                )}
                                            </div>
                                        </button>
                                    )}

                                    {/* PhonePe Payment Option */}
                                    <button
                                        type="button"
                                        onClick={() => {
                                            if (!isPhonePeEnabled) return;
                                            setFormData((prev) => ({ ...prev, paymentMethod: 'phonepe' }));
                                        }}
                                        disabled={!isPhonePeEnabled}
                                        className={`w-full flex items-center gap-3 p-3 sm:p-4 rounded-[10px] border transition-all duration-200 ${formData.paymentMethod === 'phonepe' ? 'border-[var(--color-primary)] bg-[var(--color-surface-muted)] ring-1 ring-brand-primary/20' : 'border-glowalchemy-sand bg-glowalchemy-white'} ${!isPhonePeEnabled ? 'opacity-60 cursor-not-allowed' : 'hover:border-brand-line'}`}
                                    >
                                        {/* Icon */}
                                        <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-lg bg-[#5f259f] flex items-center justify-center flex-shrink-0">
                                            <svg className="w-5 h-5 sm:w-6 sm:h-6 text-white" viewBox="0 0 24 24" fill="currentColor">
                                                <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z"/>
                                            </svg>
                                        </div>
                                        
                                        {/* Text Content */}
                                        <div className="flex-1 min-w-0 text-left">
                                            <div className="text-[13px] sm:text-[14px] font-bold text-glowalchemy-charcoal">Pay Online (UPI)</div>
                                            <div className="text-[11px] sm:text-[12px] text-brand-muted mt-0.5">
                                                {paymentMethodsState.loading
                                                    ? 'Checking availability...'
                                                    : isPhonePeEnabled
                                                        ? 'PhonePe, GPay, Paytm'
                                                        : 'Online payments are currently unavailable'}
                                            </div>
                                        </div>
                                        
                                        {/* Selection Indicator */}
                                        <div className={`w-5 h-5 sm:w-5 sm:h-5 rounded-full border-2 flex items-center justify-center flex-shrink-0 ${formData.paymentMethod === 'phonepe' ? 'border-[var(--color-primary)] bg-glowalchemy-terracotta' : 'border-brand-line'}`}>
                                            {formData.paymentMethod === 'phonepe' && (
                                                <svg className="w-3 h-3 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
                                                </svg>
                                            )}
                                        </div>
                                    </button>

                                    {/* Cash on Delivery Option */}
                                    <button
                                        type="button"
                                        onClick={() => {
                                            if (!isCodEligible) return;
                                            setFormData((prev) => ({ ...prev, paymentMethod: 'cod' }));
                                        }}
                                        disabled={!isCodEligible}
                                        className={`w-full flex items-center gap-3 p-3 sm:p-4 rounded-[10px] border transition-all duration-200 ${formData.paymentMethod === 'cod' ? 'border-[var(--color-primary)] bg-[var(--color-surface-muted)] ring-1 ring-brand-primary/20' : 'border-glowalchemy-sand bg-glowalchemy-white'} ${!isCodEligible ? 'opacity-60 cursor-not-allowed' : 'hover:border-brand-line'}`}
                                    >
                                        {/* Icon */}
                                        <div className={`w-9 h-9 sm:w-10 sm:h-10 rounded-lg flex items-center justify-center flex-shrink-0 ${formData.paymentMethod === 'cod' ? 'bg-glowalchemy-terracotta' : 'bg-brand-line/70'}`}>
                                            <svg className={`w-5 h-5 sm:w-5 sm:h-5 ${formData.paymentMethod === 'cod' ? 'text-white' : 'text-glowalchemy-warm-gray'}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 9V7a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2m2 4h10a2 2 0 002-2v-6a2 2 0 00-2-2H9a2 2 0 00-2 2v6a2 2 0 002 2zm7-5a2 2 0 11-4 0 2 2 0 014 0z" />
                                            </svg>
                                        </div>
                                        
                                        {/* Text Content */}
                                        <div className="flex-1 min-w-0 text-left">
                                            <div className="text-[13px] sm:text-[14px] font-bold text-glowalchemy-charcoal">Cash on Delivery</div>
                                            <div className="text-[11px] sm:text-[12px] text-brand-muted mt-0.5">
                                                {isCodEligible
                                                    ? 'Pay when you receive'
                                                    : (settings?.enableCod === false ? 'Currently unavailable' : 'Not eligible for this order')}
                                            </div>
                                        </div>
                                        
                                        {/* Right Side: Price or Selection Indicator */}
                                        {isCodEligible && codChargeTotal > 0 ? (
                                            <div className="flex-shrink-0">
                                                <div className="text-[11px] sm:text-[12px] font-bold text-glowalchemy-terracotta bg-glowalchemy-terracotta/10 px-2 py-1 rounded-full">
                                                    +₹{Number(codChargeTotal || 0).toFixed(0)}
                                                </div>
                                            </div>
                                        ) : (
                                            <div className={`w-5 h-5 sm:w-5 sm:h-5 rounded-full border-2 flex items-center justify-center flex-shrink-0 ${formData.paymentMethod === 'cod' ? 'border-[var(--color-primary)] bg-glowalchemy-terracotta' : 'border-brand-line'}`}>
                                                {formData.paymentMethod === 'cod' && (
                                                    <svg className="w-3 h-3 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
                                                    </svg>
                                                )}
                                            </div>
                                        )}
                                    </button>
                                </div>
                            </div>
                        </div>
                        <div className="lg:col-span-1">
                            <div className="bg-glowalchemy-white rounded-2xl shadow-lg p-6 mb-6">
                                <h2 className="text-lg font-semibold text-glowalchemy-charcoal mb-4">Order Summary</h2>

                                <div className="mb-4">
                                    <div className="text-sm font-extrabold text-glowalchemy-charcoal">Payment Method</div>
                                    <div className="mt-2 space-y-2">
                                        {isDirectUpiEnabled && (
                                            <button
                                                type="button"
                                                onClick={() => setFormData((prev) => ({ ...prev, paymentMethod: 'direct_upi' }))}
                                                className={`w-full text-left rounded-xl border px-3 py-2.5 transition ${formData.paymentMethod === 'direct_upi' ? 'border-[var(--color-primary)] ring-1 ring-brand-primary/30 bg-[var(--color-surface-muted)]' : 'border-glowalchemy-sand bg-glowalchemy-white'}`}
                                            >
                                                <div className="text-[13px] font-extrabold text-glowalchemy-charcoal">Pay using UPI</div>
                                                <div className="text-[12px] text-glowalchemy-warm-gray">GPay, PhonePe, Paytm, BHIM</div>
                                            </button>
                                        )}

                                        <button
                                            type="button"
                                            onClick={() => {
                                                if (!isPhonePeEnabled) return;
                                                setFormData((prev) => ({ ...prev, paymentMethod: 'phonepe' }));
                                            }}
                                            disabled={!isPhonePeEnabled}
                                            className={`w-full text-left rounded-xl border px-3 py-2.5 transition ${formData.paymentMethod === 'phonepe' ? 'border-[var(--color-primary)] ring-1 ring-brand-primary/30 bg-[var(--color-surface-muted)]' : 'border-glowalchemy-sand bg-glowalchemy-white'} ${!isPhonePeEnabled ? 'opacity-50 cursor-not-allowed' : ''}`}
                                        >
                                            <div className="text-[13px] font-extrabold text-glowalchemy-charcoal">Pay Online (UPI)</div>
                                            <div className="text-[12px] text-glowalchemy-warm-gray">
                                                {paymentMethodsState.loading
                                                    ? 'Checking availability...'
                                                    : isPhonePeEnabled
                                                        ? 'PhonePe payment'
                                                        : 'Currently unavailable'}
                                            </div>
                                        </button>

                                        <button
                                            type="button"
                                            onClick={() => {
                                                if (!isCodEligible) return;
                                                setFormData((prev) => ({ ...prev, paymentMethod: 'cod' }));
                                            }}
                                            disabled={!isCodEligible}
                                            className={`w-full text-left rounded-xl border px-3 py-2.5 transition ${formData.paymentMethod === 'cod' ? 'border-[var(--color-primary)] ring-1 ring-brand-primary/30 bg-[var(--color-surface-muted)]' : 'border-glowalchemy-sand bg-glowalchemy-white'} ${!isCodEligible ? 'opacity-50 cursor-not-allowed' : ''}`}
                                        >
                                            <div className="text-[13px] font-extrabold text-glowalchemy-charcoal">Cash on Delivery</div>
                                            <div className="text-[12px] text-glowalchemy-warm-gray">
                                                {isCodEligible
                                                    ? `COD Fee: ₹${Number(codChargeTotal || 0).toFixed(2)}`
                                                    : (settings?.enableCod === false ? 'COD is disabled by admin' : 'Not available for one or more items')}
                                            </div>
                                        </button>
                                    </div>
                                </div>

                                <div className="space-y-2 text-sm">
                                    <div className="flex justify-between">
                                        <span className="text-glowalchemy-warm-gray">Subtotal</span>
                                        <span className="font-semibold">₹{subtotalAmount.toFixed(2)}</span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="text-glowalchemy-warm-gray">GST</span>
                                        <span className="font-semibold">₹{taxAmount.toFixed(2)}</span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="text-glowalchemy-warm-gray">Shipping</span>
                                        <span className="font-semibold">{SHIPPING_AMOUNT === 0 ? 'FREE' : `₹${SHIPPING_AMOUNT.toFixed(2)}`}</span>
                                    </div>
                                    {formData.paymentMethod === 'cod' ? (
                                        <div className="flex justify-between">
                                            <span className="text-glowalchemy-warm-gray">COD Fee</span>
                                            <span className="font-semibold">₹{codChargeTotal.toFixed(2)}</span>
                                        </div>
                                    ) : null}
                                    <div className="border-t pt-2 flex justify-between">
                                        <span className="font-bold">Total</span>
                                        <span className="font-extrabold">₹{payableAmount.toFixed(2)}</span>
                                    </div>
                                </div>

                                <div className="mt-6 flex gap-3">
                                    <Link
                                        to="/cart"
                                        className="flex-1 border-2 border-[var(--color-primary)] text-glowalchemy-terracotta py-3 rounded-lg font-semibold text-center hover:bg-glowalchemy-terracotta hover:text-white transition-colors"
                                    >
                                        Back to Cart
                                    </Link>

                                    <button
                                        onClick={goToPayment}
                                        disabled={loading || !selectedAddressId || isAddingNew || !hasAnyPaymentMethod || !formData.paymentMethod}
                                        className="flex-1 bg-glowalchemy-terracotta text-white py-3 rounded-lg font-semibold hover:bg-[var(--color-primary-hover)] transition-colors disabled:bg-brand-sage disabled:cursor-not-allowed"
                                    >
                                        {loading ? 'Processing...' : (formData.paymentMethod === 'cod' ? 'Place COD Order' : 'Continue to Payment')}
                                    </button>
                                </div>
                            </div>
                        </div>
                    </div>

                    <div className="sm:hidden fixed bottom-0 left-0 right-0 z-sticky bg-glowalchemy-white border-t border-glowalchemy-sand px-4 py-3 pb-[calc(env(safe-area-inset-bottom)+12px)]">
                        <div className="flex items-center justify-between gap-3">
                            <div className="min-w-0">
                                <div className="text-[16px] font-extrabold text-glowalchemy-terracotta truncate">₹{payableAmount.toFixed(2)}</div>
                                <div className="text-[12px] text-brand-muted">Inclusive of all taxes</div>
                            </div>
                            <button
                                type="button"
                                onClick={goToPayment}
                                disabled={loading || !selectedAddressId || isAddingNew || !hasAnyPaymentMethod || !formData.paymentMethod}
                                className="h-12 px-6 inline-flex items-center justify-center rounded-xl bg-[var(--color-primary)] disabled:bg-[var(--color-text-muted)] text-white text-sm font-extrabold shadow-sm flex-1"
                            >
                                {loading ? 'Processing...' : (formData.paymentMethod === 'cod' ? 'Place COD Order' : 'Continue to Payment')}
                            </button>
                        </div>
                    </div>
                </div>
            </div>

            {directUpiSession ? (
                <DirectUpiModal
                    session={directUpiSession}
                    onClose={() => setDirectUpiSession(null)}
                    onConfirmed={async (verifiedData) => {
                        orderPlacedRef.current = true;
                        if (isBuyNowMode) {
                            try { sessionStorage.removeItem('buy_now'); } catch (_e) {}
                        }
                        setDirectUpiSession(null);
                        navigate('/summary', {
                            replace: true,
                            state: {
                                orderId: String(verifiedData?.orderId || ''),
                                orderNumber: String(verifiedData?.orderNumber || ''),
                                items: normalizedItems,
                                subtotal: subtotalAmount,
                                shipping: SHIPPING_AMOUNT,
                                tax: taxAmount,
                                codCharge: 0,
                                total: payableAmount,
                                paymentMethod: 'direct_upi',
                                customer: directUpiSession.customer,
                                address: directUpiSession.address,
                            },
                        });
                    }}
                />
            ) : null}
        </div>
    );
};

export default CheckoutPage;
