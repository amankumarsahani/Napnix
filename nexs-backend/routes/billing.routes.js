const express = require('express');
const router = express.Router();
const billingController = require('../controllers/billing.controller');
const inv = require('../controllers/invoicing.controller');
const { auth, isAdmin } = require('../middleware/auth');

// Public routes (required for Agency Pricing page)
router.post('/payment-link', billingController.createPaymentLink); // Generate Razorpay payment link

// All other billing routes require admin authentication
router.use(auth);
router.use(isAdmin);

// Subscription management
router.post('/subscriptions', billingController.createSubscription);
router.get('/subscriptions/:tenantId', billingController.getSubscription);
router.post('/subscriptions/:tenantId/cancel', billingController.cancelSubscription);
router.post('/subscriptions/:tenantId/pause', billingController.pauseSubscription);
router.post('/subscriptions/:tenantId/resume', billingController.resumeSubscription);

// Payment history
router.get('/payments', billingController.getAllPayments); // Admin: Get all payments
router.post('/payments/sync', billingController.syncPayment); // Admin: Manual sync
router.get('/payments/:tenantId', billingController.getPaymentHistory);

// Billing stats
// router.post('/payment-link', billingController.createPaymentLink); // Moved to public section

// Invoicing (spec admin-billing API table). Specific paths before parameterised ones.
router.get('/settings', inv.getSettings);
router.put('/settings', inv.saveSettings);

router.get('/charges', inv.listCharges);
router.post('/charges', inv.createCharge);
router.patch('/charges/:id', inv.updateCharge);

router.get('/invoices', inv.listInvoices);
router.post('/invoices', inv.createInvoice);
router.post('/invoices/issue-bulk', inv.issueBulk);
router.get('/invoices/:id', inv.getInvoice);
router.patch('/invoices/:id', inv.updateInvoice);
router.delete('/invoices/:id', inv.deleteInvoice);
router.get('/invoices/:id/pdf', inv.invoicePdf);
router.post('/invoices/:id/issue', inv.issueInvoice);
router.post('/invoices/:id/send', inv.sendInvoice);
router.post('/invoices/:id/payment-link', inv.paymentLink);
router.post('/invoices/:id/void', inv.voidInvoice);
router.post('/invoices/:id/credit-notes', inv.createCreditNote);

router.get('/receipts', inv.listReceipts);
router.post('/receipts', inv.createReceipt);
router.post('/receipts/:id/void', inv.voidReceipt);
router.post('/receipts/:id/allocate', inv.allocateReceipt);

router.post('/clients/:id/remind', inv.remindClient);

router.get('/legacy-deposits', inv.listLegacyDeposits);
router.post('/legacy-deposits/:expenseId/link', inv.linkLegacyDeposit);

router.get('/reports/dues', inv.dues);
router.get('/reports/collections', inv.collections);
router.get('/reports/profit', inv.profit);
router.get('/reports/gst-threshold', inv.gstThreshold);

router.get('/exports/sales.csv', inv.exportCsv('sales', 'salesRegisterCsv'));
router.get('/exports/receipts.csv', inv.exportCsv('receipts', 'receiptsRegisterCsv'));
router.get('/exports/expenses.csv', inv.exportCsv('expenses', 'expenseRegisterCsv'));

router.get('/summary/tenant/:tenantId', inv.tenantSummary);

module.exports = router;
