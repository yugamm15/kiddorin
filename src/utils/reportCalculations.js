// Shared money calculations for Reports, Expenses, Dashboard, Branches and Returns. Pure functions only (no React, no Supabase).

export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// Local calendar day as YYYY-MM-DD, matching <input type="date"> values
export const getLocalDateStr = (value) => {
  if (!value) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value; // DATE columns are already a calendar day
  const d = new Date(value);
  if (isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const sameId = (a, b) => a != null && b != null && String(a) === String(b);

// Splits a discount across line values in whole rupees; the largest line absorbs the rounding
// difference so the shares always add up to exactly `total`.
export const allocateDiscount = (values, total) => {
  const sum = values.reduce((s, v) => s + v, 0);
  if (!(sum > 0) || !(total > 0)) return values.map(() => 0);
  const shares = values.map(v => Math.round((v / sum) * total));
  const largest = values.indexOf(Math.max(...values));
  shares[largest] = round2(shares[largest] + total - shares.reduce((s, v) => s + v, 0));
  return shares;
};

export const getBillSubtotal = (bill) => (bill?.bill_items || []).reduce(
  (s, bi) => s + Number(bi.price_at_sale || 0) * Number(bi.quantity || 1), 0
);

export const resolveBillPaymentBreakdown = (bill) => {
  const rawMode = bill.payment_method || '';
  const pm = rawMode.toLowerCase();
  const totalAmt = Number(bill.total_amount || 0);
  const isCreditMode = pm.includes('store credit') || pm.includes('credit note');

  const credMatch = rawMode.match(/Credit\s*(?:Note)?\s*:\s*₹?([\d.]+)/i) ||
                    rawMode.match(/Store Credit\s*\(\s*₹?([\d.]+)\s*\)/i);
  let creditAmt = credMatch ? (parseFloat(credMatch[1]) || 0) : 0;

  let cashAmt = 0;
  let upiAmt = 0;
  const sc = Number(bill.split_cash || 0);
  const su = Number(bill.split_upi || 0);

  if (sc > 0 || su > 0) {
    cashAmt = sc;
    upiAmt = su;
  } else if (pm.includes('split')) {
    const match = rawMode.match(/Cash:\s*₹?([\d.]+).*?(?:GPay|UPI):\s*₹?([\d.]+)/i) || rawMode.match(/₹?([\d.]+).*?₹?([\d.]+)/);
    cashAmt = match ? (parseFloat(match[1]) || 0) : totalAmt / 2;
    upiAmt = match ? (parseFloat(match[2]) || 0) : totalAmt / 2;
  } else if (pm.includes('upi') || pm.includes('gpay')) {
    upiAmt = totalAmt;
  } else if (pm.includes('cash') || !isCreditMode) {
    cashAmt = totalAmt;
  }

  const isStoreCreditOnly = cashAmt === 0 && upiAmt === 0 && (creditAmt > 0 || isCreditMode);
  if (isStoreCreditOnly) {
    if (!credMatch) {
      // Older bills say only "Store Credit" without an amount
      creditAmt = totalAmt > 0 ? totalAmt : getBillSubtotal(bill);
    } else if (totalAmt > creditAmt) {
      // Bill was switched to Store Credit by editing: the remaining total was settled by voucher too
      creditAmt += totalAmt;
    }
  }

  return { cashAmt, upiAmt, creditAmt, isStoreCreditOnly };
};

// total_amount is what was paid AFTER store credit, so credit must be added back before
// whatever is left can be called a discount.
export const resolveBillDiscount = (bill) => {
  const { creditAmt, isStoreCreditOnly } = resolveBillPaymentBreakdown(bill);
  const settled = isStoreCreditOnly ? creditAmt : Number(bill.total_amount || 0) + creditAmt;
  return Math.max(0, round2(getBillSubtotal(bill) - settled));
};

// Value of goods sold on a bill after discount, however it was paid (cash, UPI or store credit)
export const getBillNetSale = (bill) => {
  if ((bill.bill_items || []).length === 0) {
    const { cashAmt, upiAmt, creditAmt } = resolveBillPaymentBreakdown(bill);
    return cashAmt + upiAmt + creditAmt;
  }
  return round2(getBillSubtotal(bill) - resolveBillDiscount(bill));
};

// What a customer gets back for one unit: tag price less its share of the bill's discount.
// Store credit used on the bill is a payment, not a discount, so it does not lower this.
export const getReturnUnitPrice = (bill, tagPrice) => {
  const subtotal = getBillSubtotal(bill);
  const discount = resolveBillDiscount(bill);
  return subtotal > 0 && discount > 0 ? Math.round(tagPrice * (1 - discount / subtotal)) : tagPrice;
};

export const isDefectiveReturn = (ex) => (ex.return_reason || '').startsWith('Defective / Damaged');

const getRowDiscount = (ex) => {
  const stored = Number(ex.discount || 0);
  if (stored > 0) return stored;
  const m = (ex.return_reason || '').match(/\[Disc:\s*₹?([\d.]+)\]/i);
  return m ? (parseFloat(m[1]) || 0) : 0;
};

// One exchange is saved as several rows, written one after another with no shared id.
const GROUP_GAP_MS = 10000;

/**
 * Rebuilds each customer exchange/return from its saved rows.
 *
 * Returns [{ rows, first, discount, grossNet, net, cashIn, upiIn, cashRefund, creditIssued }]
 * where net = replacement value - discount - returned value (positive: customer paid), and each
 * row is { ex, origBill, returnedVal, exchangedVal, discount }.
 */
export const buildExchangeSettlements = (exchanges, bills, productMap) => {
  const billMap = new Map((bills || []).map(b => [b.id, b]));
  const sorted = [...(exchanges || [])].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

  // 1. Group the rows
  const groups = [];
  const openGroups = new Map();
  sorted.forEach(ex => {
    const time = new Date(ex.created_at).getTime();
    const key = [ex.branch_id, ex.original_bill_id, ex.customer_phone, ex.customer_name, ex.payment_method].join('|');
    const open = openGroups.get(key);
    if (open && time - open.lastTime <= GROUP_GAP_MS) {
      open.exRows.push(ex);
      open.lastTime = time;
    } else {
      const group = { exRows: [ex], lastTime: time };
      groups.push(group);
      openGroups.set(key, group);
    }
  });

  // 2. Value each row. Unit prices are not stored, but net_amount is, so only the returned
  //    item's price has to be looked up; the replacement's price at that time follows from it.
  const issuedPrice = new Map(); // `${bill}|${product}` -> net unit price of a replacement item

  return groups.map(({ exRows }) => {
    const rows = exRows.map(ex => {
      const net = Number(ex.net_amount || 0);
      const retQty = Number(ex.returned_qty || 0);
      const exQty = Number(ex.exchanged_qty || 0);
      const hasReturn = retQty > 0 || !!ex.returned_product_id;
      const hasExchange = exQty > 0 || !!ex.exchanged_product_id;
      const origBill = billMap.get(ex.original_bill_id) || null;

      let returnedVal = 0;
      let exchangedVal = 0;
      if (hasReturn && !hasExchange) {
        returnedVal = -net;
      } else if (hasExchange && !hasReturn) {
        exchangedVal = net;
      } else if (hasReturn && hasExchange) {
        const newPrice = Number(productMap[ex.exchanged_product_id]?.selling_price || 0) * (exQty || 1);
        const origItem = (origBill?.bill_items || []).find(bi => sameId(bi.product_id, ex.returned_product_id));
        let unit = null;
        if (origItem) {
          // Same price the Returns page credits to the customer
          const tag = Number(origItem.price_at_sale || 0);
          unit = getReturnUnitPrice(origBill, tag);

          // Older returns wrongly treated store credit as a discount. Keep the price actually
          // credited back then when it is the one that matches the replacement's price.
          const subtotal = getBillSubtotal(origBill);
          const paid = Number(origBill.total_amount || 0);
          const oldUnit = subtotal > 0 && paid < subtotal ? Math.round(tag * (paid / subtotal)) : tag;
          const matches = (u) => Math.abs(u * (retQty || 1) + net - newPrice) < 0.01;
          if (oldUnit !== unit && newPrice > 0 && matches(oldUnit) && !matches(unit)) unit = oldUnit;
        } else {
          unit = issuedPrice.get(`${ex.original_bill_id}|${ex.returned_product_id}`) ?? null;
        }
        if (unit === null) {
          unit = newPrice > 0
            ? (newPrice - net) / (retQty || 1)
            : Number(productMap[ex.returned_product_id]?.selling_price || 0);
        }
        returnedVal = unit * (retQty || 1);
        exchangedVal = returnedVal + net;
        if (exchangedVal < 0) {
          exchangedVal = 0;
          returnedVal = -net;
        }
      }
      return {
        ex, origBill,
        returnedVal: round2(returnedVal),
        exchangedVal: round2(exchangedVal),
        discount: hasExchange ? getRowDiscount(ex) : 0
      };
    });

    // 3. Row discounts are rounded; the payment text holds the exact total when there is one
    const rowDiscount = rows.reduce((s, r) => s + r.discount, 0);
    const mode = exRows[0].payment_method || '';
    const exact = mode.match(/\[Discount:\s*₹?([\d.]+)\]/i);
    const drift = exact ? round2(parseFloat(exact[1]) - rowDiscount) : 0;
    // A larger gap means some rows of this exchange were deleted, so trust the remaining rows
    if (drift !== 0 && Math.abs(drift) <= rows.length) {
      const target = rows.reduce((a, b) => (b.exchangedVal > a.exchangedVal ? b : a));
      target.discount = round2(target.discount + drift);
    }

    rows.forEach(({ ex, exchangedVal, discount }) => {
      if (ex.exchanged_product_id) {
        issuedPrice.set(
          `${ex.original_bill_id}|${ex.exchanged_product_id}`,
          (exchangedVal - discount) / (Number(ex.exchanged_qty) || 1)
        );
      }
    });

    // 4. Settle the exchange once, on its overall balance
    const discount = round2(rows.reduce((s, r) => s + r.discount, 0));
    const grossNet = round2(rows.reduce((s, r) => s + Number(r.ex.net_amount || 0), 0));
    const net = round2(grossNet - discount);
    const pm = mode.toLowerCase();
    let cashIn = 0;
    let upiIn = 0;
    let cashRefund = 0;
    let creditIssued = 0;

    if (net > 0) {
      if (pm.includes('split')) { // before 'cash': "Split (Cash: ..., UPI: ...)" contains both words
        const match = mode.match(/Cash:\s*₹?([\d.]+)/i);
        cashIn = match ? Math.min(net, parseFloat(match[1]) || 0) : net / 2;
        upiIn = round2(net - cashIn);
      } else if (pm.includes('upi') || pm.includes('gpay')) {
        upiIn = net;
      } else {
        cashIn = net;
      }
    } else if (net < 0) {
      if (pm.includes('cash refund') || pm.includes('cash_refund')) cashRefund = -net;
      else creditIssued = -net;
    }

    return { rows, first: exRows[0], discount, grossNet, net, cashIn, upiIn, cashRefund, creditIssued };
  });
};

export const isFloatIn = (e) => e.category === 'Cash In (Home Float)' || e.category === 'Cash In (From Home)';
export const isFloatOut = (e) => e.category === 'Cash Out (Return to Home)' || e.category === 'Cash Out (Home Return)';

// Cash, UPI and store credit totals for the given (already filtered) records.
// `settlements` comes from buildExchangeSettlements.
export const sumPayments = ({ bills, settlements, expenses }) => {
  const t = {
    salesCash: 0, salesUpi: 0, creditNotesRedeemed: 0,
    exchangeCashIn: 0, exchangeUpiIn: 0, exchangeCashRefund: 0, creditNotesIssued: 0,
    cashExpenses: 0, upiExpenses: 0, floatIn: 0, floatOut: 0
  };
  let cashCount = 0;
  let upiCount = 0;
  let creditRedeemedCount = 0;

  bills.forEach(b => {
    const { cashAmt, upiAmt, creditAmt } = resolveBillPaymentBreakdown(b);
    t.salesCash += cashAmt;
    t.salesUpi += upiAmt;
    t.creditNotesRedeemed += creditAmt;
    if (cashAmt > 0) cashCount++;
    if (upiAmt > 0) upiCount++;
    if (creditAmt > 0) creditRedeemedCount++;
  });

  settlements.forEach(({ cashIn, upiIn, cashRefund, creditIssued }) => {
    t.exchangeCashIn += cashIn;
    t.exchangeUpiIn += upiIn;
    t.exchangeCashRefund += cashRefund;
    t.creditNotesIssued += creditIssued;
    if (cashIn > 0) cashCount++;
    if (upiIn > 0) upiCount++;
  });

  expenses.forEach(e => {
    const amt = Number(e.amount || 0);
    if (isFloatIn(e)) t.floatIn += amt;
    else if (isFloatOut(e)) t.floatOut += amt;
    else if ((e.payment_method || 'Cash').toLowerCase() === 'upi') t.upiExpenses += amt;
    else t.cashExpenses += amt;
  });

  Object.keys(t).forEach(k => { t[k] = round2(t[k]); });

  return {
    ...t, cashCount, upiCount, creditRedeemedCount,
    cashMovement: round2((t.salesCash + t.exchangeCashIn + t.floatIn) - (t.cashExpenses + t.floatOut + t.exchangeCashRefund)),
    netUpiInBank: round2((t.salesUpi + t.exchangeUpiIn) - t.upiExpenses)
  };
};

// Net sales after discounts, returns and exchanges, however they were paid
export const getNetRevenue = (bills, exchanges) => round2(
  (bills || []).reduce((s, b) => s + getBillNetSale(b), 0) +
  buildExchangeSettlements(exchanges, bills, {}).reduce((s, x) => s + x.net, 0)
);

/**
 * Cost price of a product on a given day (YYYY-MM-DD), from its purchase history, so restocking
 * at a new price does not change past profit. After the latest purchase, or with no history,
 * the product's own cost price is used (it also carries manual corrections).
 */
export const buildCostLookup = (purchases, productMap, toDateStr) => {
  const history = {};
  (purchases || []).forEach(p => {
    if (!p.product_id) return;
    (history[p.product_id] ||= []).push({
      date: toDateStr(p.date || p.created_at),
      price: Number(p.purchase_price || 0)
    });
  });
  Object.values(history).forEach(list => list.sort((a, b) => a.date.localeCompare(b.date)));

  return (productId, dateStr, fallbackProduct = null) => {
    const current = Number((productMap[productId] || fallbackProduct)?.purchase_price || 0);
    const list = history[productId];
    if (!list || !dateStr || dateStr >= list[list.length - 1].date) return current;
    if (list.every(p => p.price === list[0].price)) return current;
    const earlier = list.filter(p => p.date <= dateStr);
    return (earlier.length > 0 ? earlier[earlier.length - 1] : list[0]).price;
  };
};
