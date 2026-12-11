import { api } from "./client";

export async function fetchPaymentStatus(merchantOrderId) {
    const res = await api.get(`/payments/phonepe/status/${encodeURIComponent(merchantOrderId)}`);
    return res.data;
}

export async function verifyPayment(data) {
    const res = await api.post("/payments/verify", data);
    return res.data;
}

export async function createPaymentOrder(data) {
    const res = await api.post("/payments/create-order", data);
    return res.data;
}

export async function createDirectUpiOrder(data) {
    const res = await api.post("/payments/direct-upi/create-order", data);
    return res.data;
}

export async function getDirectUpiStatus(paymentId) {
    const res = await api.get(`/payments/direct-upi/status/${encodeURIComponent(paymentId)}`);
    return res.data;
}

export async function submitDirectUpiReference(data) {
    const res = await api.post("/payments/direct-upi/submit-reference", data);
    return res.data;
}

export async function verifyDirectUpiPayment(data) {
    const res = await api.post("/payments/direct-upi/verify", data);
    return res.data;
}
