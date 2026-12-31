import { supabase } from './supabaseClient';
import { createClient } from '@supabase/supabase-js';
import { hashPassword } from '../utils/security';
import { getNetRevenue, buildExchangeSettlements, isDefectiveReturn, resolveBillPaymentBreakdown, round2 } from '../utils/reportCalculations';

// Bill columns needed to work out net revenue
const BILL_REVENUE_COLUMNS = 'id, total_amount, payment_method, split_cash, split_upi, created_at, branch_id, bill_items(price_at_sale, quantity)';

class SupabaseDB {
  constructor() {
    this.cache = {};
  }

  async login(email, password) {
    const cleanIdentifier = String(email || '').trim();
    const cleanPassword = String(password || '').trim();

    if (!cleanIdentifier || !cleanPassword) {
      throw new Error("Invalid email or password");
    }

    // 1. Try Authenticating with Supabase Auth
    try {
      const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
        email: cleanIdentifier,
        password: cleanPassword,
      });

      if (!authError && authData?.user) {
        const { data: profile } = await supabase
          .from('users')
          .select('*, branches(*)')
          .eq('id', authData.user.id)
          .single();

        if (profile) {
          return { ...profile, branch: profile.branches };
        }
      }
    } catch {
      // Proceed to database fallback
    }

    // 2. Direct database lookup (case-insensitive on email OR username)
    let hashed = '';
    try {
      hashed = await hashPassword(cleanPassword);
    } catch {
      hashed = '';
    }

    // Fetch user candidates matching email OR username (case-insensitive)
    const { data: candidates, error: candError } = await supabase
      .from('users')
      .select('*, branches(*)')
      .or(`email.ilike.${cleanIdentifier},username.ilike.${cleanIdentifier}`);

    if (candError || !candidates || candidates.length === 0) {
      throw new Error("Invalid email or password");
    }

    // Verify password against plain password or SHA256 hashed password
    const matchedUser = candidates.find(u => {
      const dbPw = String(u.password || '');
      return dbPw === cleanPassword || (hashed && dbPw === hashed);
    });

    if (!matchedUser) {
      throw new Error("Invalid email or password");
    }

    return { ...matchedUser, branch: matchedUser.branches };
  }

  async addDealer(dealerData) {
    const { data, error } = await supabase
      .from('dealers')
      .insert([dealerData])
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async getDealers() {
    // Fetch dealers
    const { data: dealers, error: dErr } = await supabase
      .from('dealers')
      .select('*');
    if (dErr) throw dErr;

    // Fetch purchases
    const { data: purchases, error: pErr } = await supabase
      .from('purchases')
      .select('dealer_id, quantity, purchase_price');

    // It's possible purchases table is empty or fails if schema is incomplete, so we catch it gracefully
    const validPurchases = (!pErr && purchases) ? purchases : [];

    return dealers.map(d => {
      const dealerPurchases = validPurchases.filter(p => p.dealer_id === d.id);
      const total_items = dealerPurchases.reduce((sum, p) => sum + p.quantity, 0);
      const total_spent = dealerPurchases.reduce((sum, p) => sum + (p.quantity * p.purchase_price), 0);
      return { ...d, total_items, total_spent };
    });
  }

  async addStock(productData) {
    // Check if product already exists by design_number, size, and color
    const { data: existing } = await supabase
      .from('products')
      .select('*')
      .ilike('design_number', (productData.design_number || '').trim())
      .ilike('size', (productData.size || '').trim())
      .ilike('color', (productData.color || '').trim())
      .eq('branch_id', productData.branch_id)
      .maybeSingle();

    let product_id;

    // Resolve dealer id and dealer name with robust lookup and fallback
    let targetDealerId = productData.dealer_id || existing?.dealer_id || null;
    let resolvedDealerName = (productData.dealer_name || existing?.dealer_name || '').trim() || null;

    // Fetch all dealers to resolve IDs / names accurately
    const { data: allDealers } = await supabase.from('dealers').select('id, name');
    const dealersList = allDealers || [];

    // Case 1: dealer_name is provided, but targetDealerId is missing
    if (resolvedDealerName && !targetDealerId) {
      const cleanTarget = resolvedDealerName.toLowerCase().replace(/[^a-z0-9]/g, '');
      let matched = dealersList.find(d => (d.name || '').trim().toLowerCase() === resolvedDealerName.toLowerCase());
      if (!matched) {
        matched = dealersList.find(d => (d.name || '').toLowerCase().replace(/[^a-z0-9]/g, '') === cleanTarget);
      }
      if (!matched && cleanTarget.length >= 3) {
        matched = dealersList.find(d => {
          const dClean = (d.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
          return dClean.includes(cleanTarget) || cleanTarget.includes(dClean);
        });
      }

      if (matched) {
        targetDealerId = matched.id;
        resolvedDealerName = matched.name;
      } else {
        // Auto-create new dealer in dealers table so it is properly registered with a real dealer_id
        try {
          const { data: newDealer, error: newErr } = await supabase
            .from('dealers')
            .insert([{ name: resolvedDealerName, phone: '0000000000' }])
            .select()
            .single();
          if (!newErr && newDealer) {
            targetDealerId = newDealer.id;
            resolvedDealerName = newDealer.name;
            dealersList.push(newDealer);
          }
        } catch (e) {
          console.warn('Could not auto-create dealer in dealers table:', e);
        }
      }
    }

    // Case 2: targetDealerId is provided, but resolvedDealerName is missing
    if (targetDealerId && !resolvedDealerName) {
      const matched = dealersList.find(d => d.id === targetDealerId);
      if (matched) {
        resolvedDealerName = matched.name;
      } else {
        const { data: d } = await supabase.from('dealers').select('name').eq('id', targetDealerId).maybeSingle();
        if (d?.name) resolvedDealerName = d.name;
      }
    }

    // Case 3: Both targetDealerId and resolvedDealerName are still missing -> Infer from design number prefix
    if (!targetDealerId || !resolvedDealerName) {
      const des = (productData.design_number || '').trim().toUpperCase();
      let matchedDealerName = null;
      if (des.startsWith('HD-') || des.startsWith('HD') || des.startsWith('H-D')) matchedDealerName = 'HEY DEYAN';
      else if (des.startsWith('BEI') || des.startsWith('B-')) matchedDealerName = 'Beiya';
      else if (des.startsWith('M-') || des.startsWith('MIYO')) matchedDealerName = 'Miyo';
      else if (des.startsWith('DW-') || des.startsWith('DW') || des.startsWith('DONG')) matchedDealerName = 'Dongfang';
      else if (des.startsWith('XS-') || des.startsWith('XS') || des.startsWith('XIN')) matchedDealerName = 'Xintong';
      else if (des.startsWith('GS-') || des.startsWith('GS') || des.startsWith('GUHO')) matchedDealerName = 'GUHO SHAHE';
      else if (des.startsWith('HC-') || des.startsWith('HC') || des.startsWith('HUCAI')) matchedDealerName = 'HUCAI';
      else if (des.startsWith('SM-') || des.startsWith('SM') || des.startsWith('STAR')) matchedDealerName = 'STAR MERRY';
      else if (des.startsWith('PNG-') || des.startsWith('PNG')) matchedDealerName = 'PNG';
      else if (des.startsWith('LCT-') || des.startsWith('LCT')) matchedDealerName = 'LCT';
      else if (des.startsWith('SY-') || des.startsWith('SY') || des.startsWith('SHAUKNG')) matchedDealerName = 'SHAUKNG YAN YANG';
      else if (des.startsWith('BK-') || des.startsWith('BK') || des.startsWith('BABY')) matchedDealerName = 'BABY K';
      else if (des.startsWith('TK-') || des.startsWith('TK') || des.startsWith('TWO')) matchedDealerName = 'Two Kids';
      else if (des.startsWith('VK-') || des.startsWith('VK')) matchedDealerName = 'VK';
      else if (des.startsWith('JT-') || des.startsWith('JT') || des.startsWith('JTHUI')) matchedDealerName = 'Jthui - Shijing';
      else if (des.startsWith('MK-') || des.startsWith('MK')) matchedDealerName = 'MK Kids - Shijing';
      else if (des.startsWith('JM-') || des.startsWith('JM') || des.startsWith('JIAMI')) matchedDealerName = 'Jiami - Shijing';
      else if (des.startsWith('CS-') || des.startsWith('CS') || des.startsWith('CHANG')) matchedDealerName = 'Changsheng';
      else if (des.startsWith('GL-') || des.startsWith('GL') || des.startsWith('GOOD')) matchedDealerName = 'Good Luck';
      else if (des.startsWith('TB-') || des.startsWith('TB') || des.startsWith('TAO')) matchedDealerName = 'Tao Bao';
      else if (des.startsWith('SNM-') || des.startsWith('SNM') || des.startsWith('SHAO')) matchedDealerName = 'Shao Nian Meng';
      else if (des.startsWith('FDD-') || des.startsWith('FDD') || des.startsWith('FUN')) matchedDealerName = 'FUN DUO DUO';
      else if (des.startsWith('YDY-') || des.startsWith('YDY') || des.startsWith('YI DO')) matchedDealerName = 'YI DO YING';
      else if (des.startsWith('MIER-') || des.startsWith('MIER')) matchedDealerName = 'MIER';
      else if (des.startsWith('MINI-') || des.startsWith('MISS')) matchedDealerName = 'Miss Mini';
      else if (des.startsWith('LILA-') || des.startsWith('LILA')) matchedDealerName = 'LILA kids';
      else if (des.startsWith('BELE-') || des.startsWith('BELE')) matchedDealerName = 'Bele Boutique';
      else if (des.startsWith('DADIDA-') || des.startsWith('DADIDA')) matchedDealerName = 'Dadida - Shijing';
      else if (des.startsWith('J-') || des.startsWith('J')) matchedDealerName = 'J';

      if (matchedDealerName) {
        resolvedDealerName = matchedDealerName;
        const matched = dealersList.find(d => (d.name || '').trim().toLowerCase() === matchedDealerName.toLowerCase());
        if (matched) targetDealerId = matched.id;
      }
    }

    if (!resolvedDealerName) {
      resolvedDealerName = 'Direct';
    }

    if (existing) {
      // Update quantity
      const { data, error } = await supabase
        .from('products')
        .update({
          quantity: existing.quantity + parseInt(productData.quantity),
          purchase_price: parseFloat(productData.purchase_price),
          selling_price: parseFloat(productData.selling_price),
          dealer_id: targetDealerId,
          dealer_name: resolvedDealerName || existing.dealer_name || null,
          // A deleted product is brought back with the details entered now
          ...(existing.is_active === false
            ? { is_active: true, category: productData.category, gender: productData.gender }
            : {})
        })
        .eq('id', existing.id)
        .select()
        .single();
      if (error) throw error;
      product_id = data.id;
    } else {
      let newBarcode = '';
      try {
        // 1. Primary: Try calling a database function (RPC) for instant server-side calculation.
        // This is 100% accurate and takes less than 1ms even with 150,000+ rows.
        const { data, error } = await supabase.rpc('get_next_barcode');
        if (error) throw error;
        newBarcode = data;
      } catch (rpcErr) {
        console.warn("RPC 'get_next_barcode' not found or failed, falling back to client-side logic:", rpcErr.message);

        // 2. Fallback: Fetch the latest 200 products by creation time to find the newest barcode.
        const { data: skuRows } = await supabase
          .from('products')
          .select('barcode')
          .order('created_at', { ascending: false })
          .limit(200);

        let nextNum = 10001;
        if (skuRows && skuRows.length > 0) {
          skuRows.forEach(row => {
            const code = String(row.barcode || '').trim().toUpperCase();
            if (code.startsWith('P')) {
              const val = parseInt(code.substring(1), 10);
              if (!isNaN(val) && val >= 10000) {
                if (val >= nextNum) nextNum = val + 1;
              }
            }
          });
        }
        newBarcode = `P${nextNum}`;
      }

      // Insert new product
      const { data, error } = await supabase
        .from('products')
        .insert([{
          category: productData.category,
          gender: productData.gender,
          color: productData.color,
          size: productData.size,
          design_number: productData.design_number,
          barcode: newBarcode,
          purchase_price: parseFloat(productData.purchase_price),
          selling_price: parseFloat(productData.selling_price),
          quantity: parseInt(productData.quantity),
          branch_id: productData.branch_id,
          dealer_id: targetDealerId,
          dealer_name: resolvedDealerName
        }])
        .select()
        .single();
      if (error) throw error;
      product_id = data.id;
    }

    // Record the purchase
    const { error: purchaseError } = await supabase
      .from('purchases')
      .insert([{
        product_id: product_id,
        dealer_id: targetDealerId,
        dealer_name: resolvedDealerName,
        branch_id: productData.branch_id,
        quantity: parseInt(productData.quantity),
        purchase_price: parseFloat(productData.purchase_price),
        date: productData.date || new Date().toISOString()
      }]);

    if (purchaseError) throw purchaseError;
    this.cache = {}; // invalidate cache on stock update
    return true;
  }

  async checkDesignExists(design_number, branch_id) {
    if (!design_number || !branch_id) return false;
    const { data, error } = await supabase
      .from('products')
      .select('id')
      .ilike('design_number', design_number.trim())
      .eq('branch_id', branch_id)
      .eq('is_active', true)
      .limit(1);
    if (error) return false;
    return data && data.length > 0;
  }

  async getProducts(branch_id, filters = {}) {
    const hasFilters = filters.searchName || filters.searchColor || filters.searchSize;
    const cacheKey = `products_${branch_id}`;

    if (!hasFilters && this.cache[cacheKey] && (Date.now() - this.cache[cacheKey].ts < 10000)) {
      return this.cache[cacheKey].data;
    }

    let query = supabase
      .from('products')
      .select('*')
      .eq('branch_id', branch_id)
      .eq('is_active', true);

    if (filters.searchName) {
      const term = filters.searchName.trim();
      query = query.or(`design_number.ilike.%${term}%,category.ilike.%${term}%`);
    }
    if (filters.searchColor) {
      query = query.ilike('color', `%${filters.searchColor.trim()}%`);
    }
    if (filters.searchSize) {
      query = query.ilike('size', `%${filters.searchSize.trim()}%`);
    }

    // Always sort by created_at descending so that newly added items show up at the very top!
    query = query.order('created_at', { ascending: false });

    // Limit to 200 items to keep page rendering fast
    query = query.limit(200);

    const { data, error } = await query;
    if (error) throw error;

    if (!hasFilters) {
      this.cache[cacheKey] = { data, ts: Date.now() };
    }
    return data || [];
  }

  // Hides the product instead of erasing it: its purchases, sales and returns are still needed
  // by the reports. Adding the same design/size/colour again, or a returned item, brings it back.
  async deleteProduct(product_id) {
    if (!product_id) return false;
    const { data, error } = await supabase
      .from('products')
      .update({ is_active: false, quantity: 0 })
      .eq('id', product_id)
      .select('id');
    if (error) throw error;
    if (!data || data.length === 0) throw new Error('Product not found. Please refresh the page.');
    this.cache = {}; // invalidate cache
    return true;
  }

  async updateProduct(product_id, productData) {
    if (!product_id) return false;
    const { data, error } = await supabase
      .from('products')
      .update({
        category: productData.category,
        gender: productData.gender,
        color: productData.color,
        size: productData.size,
        design_number: productData.design_number,
        purchase_price: parseFloat(productData.purchase_price),
        selling_price: parseFloat(productData.selling_price),
        quantity: parseInt(productData.quantity)
      })
      .eq('id', product_id)
      .select()
      .single();
    if (error) throw error;
    this.cache = {}; // invalidate cache
    return data;
  }

  async reduceStock(product_id, qtyToRemove) {
    if (!product_id || qtyToRemove <= 0) return false;
    const { data: existing, error: fetchErr } = await supabase
      .from('products')
      .select('quantity')
      .eq('id', product_id)
      .single();
    if (fetchErr || !existing) throw new Error("Product not found");

    const newQty = existing.quantity - parseInt(qtyToRemove);
    if (newQty <= 0) {
      return await this.deleteProduct(product_id);
    } else {
      const { error } = await supabase
        .from('products')
        .update({ quantity: newQty })
        .eq('id', product_id);
      if (error) throw error;
      this.cache = {};
      return true;
    }
  }

  async getProductByBarcode(barcode, branch_id) {
    // Hardware scanners often append carriage returns (\r), newlines (\n), or whitespace
    const cleanBarcode = (barcode || '').replace(/[\r\n\t]/g, '').trim().toUpperCase();

    let { data, error } = await supabase
      .from('products')
      .select('*')
      .ilike('barcode', cleanBarcode)
      .eq('branch_id', branch_id)
      .eq('is_active', true)
      .maybeSingle();

    // Fallback: try exact match if ilike didn't hit
    if (!data && !error) {
      const res = await supabase
        .from('products')
        .select('*')
        .eq('barcode', cleanBarcode)
        .eq('branch_id', branch_id)
        .eq('is_active', true)
        .maybeSingle();
      data = res.data;
      error = res.error;
    }

    if (error || !data) throw new Error("Product not found or out of stock");
    if (data.quantity <= 0) throw new Error(`Product Out of Stock! (Available: 0)`);
    return data;
  }

  async generateBill(billData, items) {
    // 1. Insert Bill
    const { data: newBill, error: billError } = await supabase
      .from('bills')
      .insert([{
        branch_id: billData.branch_id,
        total_amount: billData.total_amount,
        payment_method: billData.payment_method,
        split_cash: billData.split_cash || 0,
        split_upi: billData.split_upi || 0,
        customer_name: billData.customer_name || 'Walk-in Customer',
        customer_phone: billData.customer_phone || null
      }])
      .select()
      .single();

    if (billError) throw billError;

    // 2. Insert Bill Items & Update Stock
    for (const item of items) {
      const { error: itemError } = await supabase
        .from('bill_items')
        .insert([{
          bill_id: newBill.id,
          product_id: item.product_id,
          quantity: item.quantity,
          price_at_sale: item.price
        }]);
      if (itemError) throw itemError;

      // Update stock
      const { data: prod } = await supabase.from('products').select('quantity').eq('id', item.product_id).maybeSingle();
      if (prod) {
        await supabase.from('products').update({ quantity: Math.max(0, Number(prod.quantity || 0) - Number(item.quantity || 1)) }).eq('id', item.product_id);
      }
    }

    this.cache = {}; // invalidate cache on sale
    return newBill;
  }

  async fetchAll(queryFn, pageSize = 1000) {
    let all = [];
    let from = 0;
    while (true) {
      const { data, error } = await queryFn().range(from, from + pageSize - 1);
      if (error) throw error;
      if (!data || data.length === 0) break;
      all.push(...data);
      if (data.length < pageSize) break;
      from += pageSize;
    }
    return all;
  }

  async getDashboardStats(branch_id = null) {
    try {
      // 1. Fetch ALL Products across pages (bypasses Supabase 1,000 limit)
      const getProductsQuery = () => {
        let q = supabase
          .from('products')
          .select('id, quantity')
          .eq('is_active', true)
          .order('id');

        if (branch_id && branch_id !== 'all') {
          q = q.eq('branch_id', branch_id);
        }
        return q;
      };

      const validProds = await this.fetchAll(getProductsQuery);

      // Total quantity of physical pieces in stock
      const totalStock = validProds.reduce((sum, p) => sum + (Number(p.quantity) || 0), 0);
      // Count of unique product catalog entries
      const totalProducts = validProds.length;
      // Low stock: items with stock > 0 and <= 5 pieces remaining
      const lowStockAlerts = validProds.filter(p => Number(p.quantity) > 0 && Number(p.quantity) <= 5).length;

      // 2. Fetch ALL Bills (Total Bills & Total Revenue)
      const getBillsQuery = () => {
        let q = supabase
          .from('bills')
          .select(BILL_REVENUE_COLUMNS)
          .order('id');

        if (branch_id && branch_id !== 'all') {
          q = q.eq('branch_id', branch_id);
        }
        return q;
      };

      const validBills = await this.fetchAll(getBillsQuery);

      const todaySalesCount = validBills.length;

      const getExQuery = () => {
        let q = supabase.from('returns_exchanges').select('*').order('id');
        if (branch_id && branch_id !== 'all') {
          q = q.eq('branch_id', branch_id);
        }
        return q;
      };
      const exData = await this.fetchAll(getExQuery);
      // Total Revenue after discounts, returns and exchanges (same as the Branch-wise Report)
      const totalRevenue = getNetRevenue(validBills, exData);

      // 3. Branches Count
      const { count: totalBranches } = await supabase
        .from('branches')
        .select('*', { count: 'exact', head: true });

      // 4. Recent Transactions
      let recQuery = supabase
        .from('bills')
        .select('*, branches(name)')
        .order('created_at', { ascending: false })
        .limit(5);

      if (branch_id && branch_id !== 'all') {
        recQuery = recQuery.eq('branch_id', branch_id);
      }

      const { data: recentTransactions } = await recQuery;

      return {
        totalStock,
        totalProducts,
        todaySalesCount,
        todayRevenue: totalRevenue,
        totalBranches: totalBranches || 1,
        lowStockAlerts,
        recentTransactions: recentTransactions || []
      };
    } catch (err) {
      console.error("Error in getDashboardStats:", err);
      return {
        totalStock: 0,
        totalProducts: 0,
        todaySalesCount: 0,
        todayRevenue: 0,
        totalBranches: 1,
        lowStockAlerts: 0,
        recentTransactions: []
      };
    }
  }

  async getBranchesWithStats() {
    const { data: branches, error: bErr } = await supabase.from('branches').select('*');
    if (bErr) throw bErr;

    const branchesWithStats = await Promise.all(branches.map(async (branch) => {
      const prods = await this.fetchAll(() =>
        supabase.from('products').select('quantity').eq('branch_id', branch.id).eq('is_active', true).order('id')
      );
      const stockItems = prods ? prods.reduce((sum, p) => sum + (Number(p.quantity) || 0), 0) : 0;

      const bills = await this.fetchAll(() =>
        supabase.from('bills').select(BILL_REVENUE_COLUMNS).eq('branch_id', branch.id).order('id')
      );
      const totalBills = bills ? bills.length : 0;
      const exchanges = await this.fetchAll(() =>
        supabase.from('returns_exchanges').select('*').eq('branch_id', branch.id).order('id')
      );
      const totalRevenue = getNetRevenue(bills, exchanges);

      // Find an admin user for this branch
      const { data: admins } = await supabase.from('users').select('email').eq('branch_id', branch.id).limit(1);
      const adminEmail = admins && admins.length > 0 ? admins[0].email : 'Admin';

      return {
        ...branch,
        admin: adminEmail,
        stockItems,
        totalBills,
        totalRevenue
      };
    }));

    return branchesWithStats;
  }

  async addBranch(branchData) {
    // 1. Insert into branches table
    const { data: newBranch, error: branchError } = await supabase
      .from('branches')
      .insert([{
        name: branchData.name,
        address: branchData.address || '',
        phone: branchData.phone || ''
      }])
      .select()
      .single();

    if (branchError) throw branchError;

    // 2. Register user in Supabase Auth using a temporary client without persisting session
    const tempClient = createClient(
      import.meta.env.VITE_SUPABASE_URL,
      import.meta.env.VITE_SUPABASE_ANON_KEY,
      { auth: { persistSession: false, autoRefreshToken: false } }
    );

    const { data: authData } = await tempClient.auth.signUp({
      email: branchData.email,
      password: branchData.password
    });

    const userId = authData?.user?.id || crypto.randomUUID();
    const hashedPassword = await hashPassword(branchData.password);

    // 3. Save branch user login credentials linked to this branch_id
    const { error: userError } = await supabase
      .from('users')
      .insert([{
        id: userId,
        username: branchData.name,
        email: branchData.email,
        password: hashedPassword,
        branch_id: newBranch.id,
        role: 'admin'
      }]);

    if (userError) throw userError;

    return newBranch;
  }

  async getCustomerBills(branch_id) {
    const { data, error } = await supabase
      .from('bills')
      .select('*, bill_items(*, products(*))')
      .eq('branch_id', branch_id)
      .order('created_at', { ascending: false });

    if (error) throw error;
    return data || [];
  }

  async getBranchReturns(branch_id) {
    const { data, error } = await supabase
      .from('returns_exchanges')
      .select('*')
      .eq('branch_id', branch_id)
      .order('created_at', { ascending: false });
    if (error || !data) return [];

    const allPIds = [...new Set([
      ...data.map(r => r.exchanged_product_id),
      ...data.map(r => r.returned_product_id)
    ].filter(Boolean))];

    if (allPIds.length > 0) {
      const { data: prods } = await supabase.from('products').select('*').in('id', allPIds);
      if (prods) {
        const prodMap = {};
        prods.forEach(p => prodMap[p.id] = p);
        data.forEach(r => {
          if (r.exchanged_product_id) r.exchanged_product = prodMap[r.exchanged_product_id];
          if (r.returned_product_id) r.returned_product = prodMap[r.returned_product_id];
        });
      }
    }
    return data;
  }

  async updateBill(bill_id, updateData) {
    if (!bill_id) throw new Error("Bill ID required");

    // Whitelist allowed fields: customer name, phone, payment method, cash/upi split, created_at
    // Product details and items are strictly NOT modified to preserve inventory accuracy
    const allowed = {};
    if (updateData.customer_name !== undefined) allowed.customer_name = updateData.customer_name.trim() || 'Walk-in Customer';
    if (updateData.customer_phone !== undefined) allowed.customer_phone = updateData.customer_phone.trim() || null;
    if (updateData.payment_method !== undefined) allowed.payment_method = updateData.payment_method;
    if (updateData.split_cash !== undefined) allowed.split_cash = Number(updateData.split_cash || 0);
    if (updateData.split_upi !== undefined) allowed.split_upi = Number(updateData.split_upi || 0);
    if (updateData.created_at !== undefined) allowed.created_at = updateData.created_at;

    const { data, error } = await supabase
      .from('bills')
      .update(allowed)
      .eq('id', bill_id)
      .select('*, bill_items(*, products(*))')
      .single();

    if (error) throw error;

    // Keep linked returns/exchanges in sync if customer details changed
    if (allowed.customer_name || allowed.customer_phone !== undefined) {
      const syncObj = {};
      if (allowed.customer_name) syncObj.customer_name = allowed.customer_name;
      if (allowed.customer_phone !== undefined) syncObj.customer_phone = allowed.customer_phone;
      await supabase.from('returns_exchanges').update(syncObj).eq('original_bill_id', bill_id);
    }

    this.cache = {}; // invalidate cache
    return data;
  }

  async deleteBill(bill_id) {
    if (!bill_id) return false;

    // 0. Fetch bill details
    const { data: bill, error: billErr } = await supabase
      .from('bills').select('*, bill_items(price_at_sale, quantity)').eq('id', bill_id).maybeSingle();
    if (billErr) throw billErr;
    if (!bill) throw new Error('This bill was already deleted. Please refresh the page.');

    const { data: rets, error: retErr } = await supabase
      .from('returns_exchanges').select('*').eq('original_bill_id', bill_id);
    if (retErr) throw retErr;

    // Store credit the customer spent on this bill goes back to them; credit notes issued for
    // its returns are cancelled.
    const creditUsed = resolveBillPaymentBreakdown(bill).creditAmt;
    const settlements = buildExchangeSettlements(rets, [bill], {});
    const creditIssued = round2(settlements.reduce((s, x) => s + x.creditIssued, 0));
    const custPhone = (bill.customer_phone || rets?.find(r => r.customer_phone)?.customer_phone || '').trim();
    if (creditUsed > 0 && !custPhone) {
      throw new Error(`₹${creditUsed} store credit was used on this bill, but it has no phone number to return it to. Edit the bill and add the customer's phone number first.`);
    }

    // Net change per phone: a return can be credited to a different number than the bill's
    const creditChanges = { [custPhone]: creditUsed };
    settlements.forEach(({ first, creditIssued: issued }) => {
      const phone = (first.customer_phone || '').trim() || custPhone;
      creditChanges[phone] = round2((creditChanges[phone] || 0) - issued);
    });

    // 1. Reverse stock changes and delete all return records (credit is settled once in step 4)
    await this.deleteReturnRows((rets || []).map(r => r.id));

    // 2. Find all bill items and restore stock to inventory
    const { data: bItems } = await supabase.from('bill_items').select('*').eq('bill_id', bill_id);
    if (bItems && bItems.length > 0) {
      for (const bi of bItems) {
        if (bi.product_id) {
          const { data: prod } = await supabase.from('products').select('quantity').eq('id', bi.product_id).maybeSingle();
          if (prod) {
            await supabase.from('products').update({ quantity: Number(prod.quantity) + Number(bi.quantity), is_active: true }).eq('id', bi.product_id);
          }
        }
      }
    }

    // 3. Delete bill items and bill record
    await supabase.from('bill_items').delete().eq('bill_id', bill_id);
    const { data: deleted, error } = await supabase.from('bills').delete().eq('id', bill_id).select('id');
    if (error) throw error;
    this.cache = {}; // invalidate cache

    // 4. Settle the customer's credit balance once, and only if this call removed the bill
    const result = { creditReturned: 0, creditCancelled: 0, creditError: null };
    if (!deleted || deleted.length === 0) return result;
    try {
      for (const [phone, change] of Object.entries(creditChanges)) {
        if (!phone) continue;
        if (change > 0) {
          await this.addCustomerCredit(phone, bill.branch_id, change, bill.customer_name);
        } else if (change < 0) {
          await this.deductCustomerCredit(phone, bill.branch_id, -change);
        }
      }
      result.creditReturned = creditUsed;
      result.creditCancelled = creditIssued;
    } catch (err) {
      console.error('Credit balance update failed after bill deletion:', err);
      result.creditError = `Bill deleted, but the store credit of ${custPhone} was not updated (₹${creditUsed} to return, ₹${creditIssued} to cancel). Please note this down.`;
    }
    return result;
  }

  // Deletes return rows and reverses their stock changes. Only rows this call really removed are
  // reversed, so a repeated click cannot change stock twice. Returns the removed rows.
  async deleteReturnRows(ids) {
    if (ids.length === 0) return [];
    const { data: removed, error } = await supabase.from('returns_exchanges').delete().in('id', ids).select('*');
    if (error) throw error;
    this.cache = {}; // invalidate cache

    for (const ret of removed || []) {
      // Take the returned item back out of stock (defective items were never added to it)
      if (ret.returned_product_id && !isDefectiveReturn(ret)) {
        const { data: retProd } = await supabase.from('products').select('quantity').eq('id', ret.returned_product_id).maybeSingle();
        if (retProd) {
          await supabase.from('products').update({ quantity: Math.max(0, Number(retProd.quantity) - Number(ret.returned_qty)) }).eq('id', ret.returned_product_id);
        }
      }
      // Put the replacement item back into stock
      if (ret.exchanged_product_id) {
        const { data: exProd } = await supabase.from('products').select('quantity').eq('id', ret.exchanged_product_id).maybeSingle();
        if (exProd) {
          await supabase.from('products').update({ quantity: Number(exProd.quantity) + Number(ret.exchanged_qty), is_active: true }).eq('id', ret.exchanged_product_id);
        }
      }
    }
    return removed || [];
  }

  // Undoes one customer return/exchange. It may be saved as several rows that were settled
  // together, so all of them are deleted and the credit note is cancelled once, for its real amount.
  async deleteReturn(return_id) {
    if (!return_id) return false;
    const { data: ret, error: retErr } = await supabase
      .from('returns_exchanges').select('*').eq('id', return_id).maybeSingle();
    if (retErr) throw retErr;
    if (!ret) throw new Error('This return was already deleted. Please refresh the page.');

    let related = [ret];
    if (ret.original_bill_id) {
      const { data, error } = await supabase
        .from('returns_exchanges').select('*').eq('original_bill_id', ret.original_bill_id);
      if (error) throw error;
      related = data;
    }
    const settlement = buildExchangeSettlements(related, [], {}).find(s => s.rows.some(r => r.ex.id === return_id));
    if (!settlement) throw new Error('This return was already deleted. Please refresh the page.');

    let custPhone = (ret.customer_phone || '').trim();
    if (settlement.creditIssued > 0 && !custPhone && ret.original_bill_id) {
      const { data: origBill } = await supabase.from('bills').select('customer_phone').eq('id', ret.original_bill_id).maybeSingle();
      custPhone = (origBill?.customer_phone || '').trim();
    }

    const removed = await this.deleteReturnRows(settlement.rows.map(r => r.ex.id));
    const result = { deletedIds: removed.map(r => r.id), creditCancelled: 0, creditShortfall: 0 };
    if (removed.length > 0 && settlement.creditIssued > 0) {
      result.creditCancelled = await this.deductCustomerCredit(custPhone, ret.branch_id, settlement.creditIssued);
      result.creditShortfall = round2(settlement.creditIssued - result.creditCancelled);
    }
    return result;
  }

  async processExchange(exchangeData) {
    // 1. Insert into returns_exchanges
    const { data: exRecord, error: exErr } = await supabase
      .from('returns_exchanges')
      .insert([exchangeData])
      .select()
      .single();
    if (exErr) throw exErr;

    // 2. Adjust Stock for Returned Item (+ adds to stock, unless Defective / Damaged)
    if (exchangeData.returned_product_id && exchangeData.return_reason !== 'Defective / Damaged') {
      const { data: retProd } = await supabase.from('products').select('quantity').eq('id', exchangeData.returned_product_id).maybeSingle();
      if (retProd) {
        await supabase.from('products').update({ quantity: Number(retProd.quantity || 0) + Number(exchangeData.returned_qty || 1), is_active: true }).eq('id', exchangeData.returned_product_id);
      }
    }

    // 3. Adjust Stock for New Exchanged Item (- subtracts from stock)
    if (exchangeData.exchanged_product_id) {
      const { data: exProd } = await supabase.from('products').select('quantity').eq('id', exchangeData.exchanged_product_id).maybeSingle();
      if (exProd) {
        await supabase.from('products').update({ quantity: Math.max(0, Number(exProd.quantity || 0) - Number(exchangeData.exchanged_qty || 1)) }).eq('id', exchangeData.exchanged_product_id);
      }
    }

    // 4. Record Store Credit if net_amount < 0
    if (exchangeData.net_amount < 0 && exchangeData.customer_phone) {
      const creditAmt = Math.abs(exchangeData.net_amount);
      const { data: existCredit } = await supabase
        .from('customer_credits')
        .select('*')
        .eq('branch_id', exchangeData.branch_id)
        .eq('customer_phone', exchangeData.customer_phone)
        .maybeSingle();

      if (existCredit) {
        await supabase
          .from('customer_credits')
          .update({ balance: Number(existCredit.balance) + creditAmt, updated_at: new Date().toISOString() })
          .eq('id', existCredit.id);
      } else {
        await supabase
          .from('customer_credits')
          .insert([{ branch_id: exchangeData.branch_id, customer_phone: exchangeData.customer_phone, customer_name: exchangeData.customer_name, balance: creditAmt }]);
      }

      const { data: br } = await supabase.from('branches').select('customer_credits_balance').eq('id', exchangeData.branch_id).maybeSingle();
      if (br) {
        await supabase
          .from('branches')
          .update({ customer_credits_balance: Number(br.customer_credits_balance || 0) + creditAmt })
          .eq('id', exchangeData.branch_id);
      }
    }

    this.cache = {}; // invalidate cache
    return exRecord;
  }

  // Past customers of this branch whose phone number contains the typed digits.
  // There is no customers table, so they come from earlier bills and store credit.
  async searchCustomersByPhone(text, branch_id) {
    const digits = String(text || '').replace(/\D/g, '');
    if (digits.length < 3 || !branch_id) return [];
    const find = (table, columns, dateColumn) => {
      let q = supabase.from(table).select(columns).eq('branch_id', branch_id).ilike('customer_phone', `%${digits}%`);
      if (dateColumn) q = q.order(dateColumn, { ascending: false });
      return q.limit(200);
    };
    const [billRes, creditRes] = await Promise.all([
      find('bills', 'customer_name, customer_phone, created_at', 'created_at'),
      find('customer_credits', 'customer_name, customer_phone, balance')
    ]);
    if (billRes.error) throw billRes.error;
    if (creditRes.error) throw creditRes.error;

    // Credit rows go first so the number the credit is saved under is the one that gets filled in.
    // Numbers are compared on their last 10 digits, so +91 does not list a customer twice.
    const customers = new Map();
    [...(creditRes.data || []), ...(billRes.data || [])].forEach(row => {
      const phone = String(row.customer_phone || '').trim();
      const key = phone.replace(/\D/g, '').slice(-10);
      if (!key) return;
      if (!customers.has(key)) customers.set(key, { phone, name: '', credit: 0 });
      const customer = customers.get(key);
      customer.credit += Number(row.balance || 0);
      const name = String(row.customer_name || '').trim();
      if (!customer.name && name && !/^walk-?in/i.test(name)) customer.name = name;
    });
    const startsWith = c => (c.phone.replace(/\D/g, '').slice(-10).startsWith(digits) ? 0 : 1);
    return [...customers.values()].sort((a, b) => startsWith(a) - startsWith(b)).slice(0, 8);
  }

  async getCustomerCredit(phone, branch_id) {
    if (!phone) return 0;
    const { data } = await supabase
      .from('customer_credits')
      .select('balance')
      .eq('branch_id', branch_id)
      .eq('customer_phone', phone)
      .maybeSingle();
    return data ? Number(data.balance) : 0;
  }

  async addCustomerCredit(phone, branch_id, amount, customer_name = null) {
    const { data: existing, error: findErr } = await supabase
      .from('customer_credits')
      .select('*')
      .eq('branch_id', branch_id)
      .eq('customer_phone', phone)
      .maybeSingle();
    if (findErr) throw findErr;

    // The row is removed when a balance reaches zero, so it may have to be created again
    const { error } = existing
      ? await supabase
        .from('customer_credits')
        .update({ balance: round2(Number(existing.balance || 0) + amount), updated_at: new Date().toISOString() })
        .eq('id', existing.id)
      : await supabase
        .from('customer_credits')
        .insert([{ branch_id, customer_phone: phone, customer_name, balance: amount }]);
    if (error) throw error;

    const { data: br } = await supabase.from('branches').select('customer_credits_balance').eq('id', branch_id).maybeSingle();
    if (br) {
      await supabase
        .from('branches')
        .update({ customer_credits_balance: round2(Number(br.customer_credits_balance || 0) + amount) })
        .eq('id', branch_id);
    }
  }

  // Returns the amount actually taken off, which is less than asked if the balance was too low
  async deductCustomerCredit(phone, branch_id, amount) {
    if (!phone || amount <= 0) return 0;
    const cleanPhone = String(phone).replace(/\s+/g, '').trim();
    const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;

    // Search by branch and exact phone first
    let query = supabase.from('customer_credits').select('*');
    if (branch_id && branch_id !== 'all') {
      query = query.eq('branch_id', branch_id);
    }
    const { data: list } = await query;

    let existCredit = null;
    if (list && list.length > 0) {
      existCredit = list.find(c => {
        const p = String(c.customer_phone || '').replace(/\s+/g, '').trim();
        return p === cleanPhone || (last10.length >= 7 && p.includes(last10));
      });
    }

    // Fallback search across all customer_credits without branch filter if not found
    if (!existCredit) {
      const { data: allCredits } = await supabase.from('customer_credits').select('*');
      if (allCredits && allCredits.length > 0) {
        existCredit = allCredits.find(c => {
          const p = String(c.customer_phone || '').replace(/\s+/g, '').trim();
          return p === cleanPhone || (last10.length >= 7 && p.includes(last10));
        });
      }
    }

    if (existCredit) {
      const newBal = Math.max(0, Number(existCredit.balance || 0) - Number(amount));
      if (newBal <= 0) {
        // Balance reached zero: completely delete the credit note row
        await supabase.from('customer_credits').delete().eq('id', existCredit.id);
      } else {
        await supabase
          .from('customer_credits')
          .update({ balance: newBal, updated_at: new Date().toISOString() })
          .eq('id', existCredit.id);
      }

      const targetBranch = branch_id || existCredit.branch_id;
      if (targetBranch) {
        const { data: br } = await supabase.from('branches').select('customer_credits_balance').eq('id', targetBranch).maybeSingle();
        if (br) {
          const newBranchBal = Math.max(0, Number(br.customer_credits_balance || 0) - Number(amount));
          await supabase.from('branches').update({ customer_credits_balance: newBranchBal }).eq('id', targetBranch);
        }
      }
      return Math.min(Number(existCredit.balance || 0), Number(amount));
    }
    return 0;
  }

  async getCategories() {
    const defaultCategories = ['T-Shirt', 'Frock', 'Pant', 'Shirt', 'Jacket', 'Shorts', 'Dress', 'Top', 'Leggings', 'Dungaree', 'Night Suit'];
    try {
      const { data, error } = await supabase.from('categories').select('*').order('name');
      if (error || !data || data.length === 0) {
        return defaultCategories.map((c, i) => ({ id: `def-${i}`, name: c }));
      }
      return data;
    } catch (e) {
      return defaultCategories.map((c, i) => ({ id: `def-${i}`, name: c }));
    }
  }

  async addCategory(name) {
    const { data, error } = await supabase.from('categories').insert([{ name: name.trim() }]).select().single();
    if (error) throw error;
    return data;
  }

  async deleteCategory(id) {
    if (String(id).startsWith('def-')) throw new Error("Please run the database upgrade query in Supabase first.");
    const { error } = await supabase.from('categories').delete().eq('id', id);
    if (error) throw error;
  }

  async getSizes() {
    const defaultSizes = ['80', '90', '100', '110', '120', '130', '140', '150', '160', '170'];
    try {
      const { data, error } = await supabase.from('sizes').select('*').order('name');
      if (error || !data || data.length === 0) {
        return defaultSizes.map((s, i) => ({ id: `def-${i}`, name: s }));
      }
      return data;
    } catch (e) {
      return defaultSizes.map((s, i) => ({ id: `def-${i}`, name: s }));
    }
  }

  async addSize(name) {
    const { data, error } = await supabase.from('sizes').insert([{ name: name.trim() }]).select().single();
    if (error) throw error;
    return data;
  }

  async deleteSize(id) {
    if (String(id).startsWith('def-')) throw new Error("Please run the database upgrade query in Supabase first.");
    const { error } = await supabase.from('sizes').delete().eq('id', id);
    if (error) throw error;
  }

  async getExpenses(branch_id = null) {
    return this.fetchAll(() => {
      let query = supabase.from('shop_expenses').select('*')
        .order('expense_date', { ascending: false })
        .order('created_at', { ascending: false })
        .order('id');
      if (branch_id && branch_id !== 'all') {
        query = query.eq('branch_id', branch_id);
      }
      return query;
    });
  }

  async addExpense(expenseData) {
    const { data, error } = await supabase
      .from('shop_expenses')
      .insert([{
        branch_id: expenseData.branch_id,
        amount: parseFloat(expenseData.amount),
        category: expenseData.category || 'Other',
        description: expenseData.description,
        payment_method: expenseData.payment_method || 'Cash',
        expense_date: expenseData.expense_date || new Date().toISOString().split('T')[0]
      }])
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async deleteExpense(id) {
    const { error } = await supabase.from('shop_expenses').delete().eq('id', id);
    if (error) throw error;
  }

  async processMultipleExchange(payload) {
    const { branch_id, original_bill_id, customer_name, customer_phone, returns, exchanges, overall_net_amount, discount, payment_method } = payload;

    const totalExchangedVal = (exchanges || []).reduce((s, e) => s + (Number(e.price || 0) * Number(e.qty || 1)), 0);
    const totalDiscount = Number(discount || 0);

    // 1. Generate paired rows using our helper logic
    const pairedRows = [];
    let retIdx = 0;
    let exIdx = 0;
    const rets = returns.map(r => ({ ...r }));
    const exchs = exchanges.map(e => ({ ...e }));

    while (retIdx < rets.length || exIdx < exchs.length) {
      const ret = rets[retIdx];
      const ex = exchs[exIdx];

      let returned_product_id = null;
      let returned_qty = 0;
      let returned_price = 0;
      let return_reason = null;

      let exchanged_product_id = null;
      let exchanged_qty = 0;
      let exchanged_price = 0;

      if (ret && ex) {
        const qty = Math.min(ret.qty, ex.qty);
        returned_product_id = ret.product_id;
        returned_qty = qty;
        returned_price = ret.price;
        return_reason = ret.reason;

        exchanged_product_id = ex.product_id;
        exchanged_qty = qty;
        exchanged_price = ex.price;

        ret.qty -= qty;
        ex.qty -= qty;

        if (ret.qty <= 0) retIdx++;
        if (ex.qty <= 0) exIdx++;
      } else if (ret) {
        returned_product_id = ret.product_id;
        returned_qty = ret.qty;
        returned_price = ret.price;
        return_reason = ret.reason;

        retIdx++;
      } else if (ex) {
        exchanged_product_id = ex.product_id;
        exchanged_qty = ex.qty;
        exchanged_price = ex.price;

        exIdx++;
      }

      const rowNetAmount = (exchanged_price * exchanged_qty) - (returned_price * returned_qty);
      const rowExchVal = exchanged_price * exchanged_qty;
      const rowDiscountShare = (totalExchangedVal > 0 && exchanged_product_id)
        ? Math.round((rowExchVal / totalExchangedVal) * totalDiscount)
        : 0;

      pairedRows.push({
        branch_id,
        original_bill_id,
        customer_name,
        customer_phone,
        returned_product_id,
        returned_qty,
        exchanged_product_id,
        exchanged_qty,
        net_amount: rowNetAmount,
        return_reason: rowDiscountShare > 0 ? `${return_reason || 'Exchange'} [Disc: ₹${rowDiscountShare}]` : (return_reason || 'Return'),
        discount: rowDiscountShare,
        payment_method: payment_method || (overall_net_amount < 0 ? 'Store Credit Note' : 'Even Exchange')
      });
    }

    // 2. Insert all paired rows and adjust stock for each
    const insertedRecords = [];
    for (const row of pairedRows) {
      let insertPayload = { ...row };
      let { data: exRecord, error: exErr } = await supabase
        .from('returns_exchanges')
        .insert([insertPayload])
        .select()
        .single();

      if (exErr && exErr.message && exErr.message.includes('discount')) {
        console.warn("Column 'discount' does not exist in 'returns_exchanges' table. Retrying insert without it.");
        delete insertPayload.discount;
        const res = await supabase
          .from('returns_exchanges')
          .insert([insertPayload])
          .select()
          .single();
        exRecord = res.data;
        exErr = res.error;
      }

      if (exErr) throw exErr;
      insertedRecords.push(exRecord);
    }

    // 2. Adjust Stock for Returned Items (+ adds to store inventory, unless Defective / Damaged)
    const returnStockMap = {};
    (returns || []).forEach(r => {
      if (r.product_id && r.reason !== 'Defective / Damaged') {
        returnStockMap[r.product_id] = (returnStockMap[r.product_id] || 0) + Number(r.qty || 1);
      }
    });

    for (const prodId of Object.keys(returnStockMap)) {
      const { data: retProd } = await supabase.from('products').select('quantity').eq('id', prodId).maybeSingle();
      if (retProd) {
        const newQty = Number(retProd.quantity || 0) + Number(returnStockMap[prodId]);
        await supabase.from('products').update({ quantity: newQty, is_active: true }).eq('id', prodId);
      }
    }

    // 3. Adjust Stock for New Exchanged Items (- deducts from store inventory)
    const exchangeStockMap = {};
    (exchanges || []).forEach(e => {
      if (e.product_id) {
        exchangeStockMap[e.product_id] = (exchangeStockMap[e.product_id] || 0) + Number(e.qty || 1);
      }
    });

    for (const prodId of Object.keys(exchangeStockMap)) {
      const { data: exProd } = await supabase.from('products').select('quantity').eq('id', prodId).maybeSingle();
      if (exProd) {
        const newQty = Math.max(0, Number(exProd.quantity || 0) - Number(exchangeStockMap[prodId]));
        await supabase.from('products').update({ quantity: newQty }).eq('id', prodId);
      }
    }

    // 3. Record Store Credit once if overall_net_amount < 0
    if (overall_net_amount < 0 && customer_phone) {
      const creditAmt = Math.abs(overall_net_amount);
      const { data: existCredit } = await supabase
        .from('customer_credits')
        .select('*')
        .eq('branch_id', branch_id)
        .eq('customer_phone', customer_phone)
        .maybeSingle();

      if (existCredit) {
        await supabase
          .from('customer_credits')
          .update({ balance: Number(existCredit.balance) + creditAmt, updated_at: new Date().toISOString() })
          .eq('id', existCredit.id);
      } else {
        await supabase
          .from('customer_credits')
          .insert([{ branch_id, customer_phone, customer_name, balance: creditAmt }]);
      }

      const { data: br } = await supabase.from('branches').select('customer_credits_balance').eq('id', branch_id).maybeSingle();
      if (br) {
        await supabase
          .from('branches')
          .update({ customer_credits_balance: Number(br.customer_credits_balance || 0) + creditAmt })
          .eq('id', branch_id);
      }
    }

    this.cache = {}; // invalidate cache
    return insertedRecords[0] || null;
  }
}

export const db = new SupabaseDB();
