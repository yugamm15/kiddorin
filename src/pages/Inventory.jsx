import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { usePricePrivacy } from '../context/PricePrivacyContext';
import MaskedPrice from '../components/MaskedPrice';
import { db } from '../services/db';
import toast from 'react-hot-toast';

const Inventory = () => {
  const { user } = useAuth();
  const { isPriceUnlocked, openUnlockModal } = usePricePrivacy();
  const [products, setProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchName, setSearchName] = useState('');
  const [searchColor, setSearchColor] = useState('');
  const [searchSize, setSearchSize] = useState('');

  const [dealers, setDealers] = useState([]);
  const [categories, setCategories] = useState([]);
  const [sizes, setSizes] = useState([]);
  const [restockProduct, setRestockProduct] = useState(null);
  const [restockQty, setRestockQty] = useState('');
  const [restockPrice, setRestockPrice] = useState('');
  const [restockDealer, setRestockDealer] = useState('');

  const [deleteProductItem, setDeleteProductItem] = useState(null);
  const [deleteQty, setDeleteQty] = useState('');

  const [editProduct, setEditProduct] = useState(null);
  const [editForm, setEditForm] = useState({
    category: '',
    gender: '',
    design_number: '',
    color: '',
    size: '',
    quantity: '',
    purchase_price: '',
    selling_price: ''
  });

  useEffect(() => {
    db.getDealers().then(setDealers);
    db.getCategories().then(data => setCategories(data.map(c => c.name)));
    db.getSizes().then(data => setSizes(data.map(s => s.name)));
  }, []);

  useEffect(() => {
    if (!user?.branch_id) return;

    const delayDebounceFn = setTimeout(() => {
      setLoading(true);
      db.getProducts(user.branch_id, {
        searchName,
        searchColor,
        searchSize
      }).then(data => {
        setProducts(data || []);
        setLoading(false);
      }).catch(() => setLoading(false));
    }, 300);

    return () => clearTimeout(delayDebounceFn);
  }, [user, searchName, searchColor, searchSize]);

  const openRestock = (product) => {
    setRestockProduct(product);
    setRestockPrice(product.purchase_price);
    setRestockQty('');
    setRestockDealer(product.dealer_id || '');
  };

  const handleRestock = async () => {
    if (!restockQty || parseInt(restockQty) <= 0) {
      toast.error('Enter valid quantity');
      return;
    }
    const toastId = toast.loading('Adding restock to inventory... Please wait ⏳');
    try {
      const chosenDealerId = restockDealer || restockProduct.dealer_id || null;
      const matchedDealer = dealers.find(d => d.id === chosenDealerId);
      const chosenDealerName = matchedDealer ? matchedDealer.name : (restockProduct.dealer_name || null);

      await db.addStock({
        category: restockProduct.category,
        gender: restockProduct.gender,
        design_number: restockProduct.design_number,
        color: restockProduct.color,
        size: restockProduct.size,
        quantity: restockQty,
        purchase_price: restockPrice,
        selling_price: restockProduct.selling_price,
        dealer_id: chosenDealerId,
        dealer_name: chosenDealerName,
        branch_id: user.branch_id,
        date: new Date().toISOString().split('T')[0]
      });
      toast.success(`Successfully added ${restockQty} to stock!`, { id: toastId });
      setRestockProduct(null);
      // Refresh products list
      const data = await db.getProducts(user.branch_id);
      setProducts(data || []);
    } catch (err) {
      toast.error(err.message, { id: toastId });
    }
  };

  const openDeleteModal = (product) => {
    setDeleteProductItem(product);
    setDeleteQty('');
  };

  const handleConfirmDeleteStock = async () => {
    if (!deleteQty || parseInt(deleteQty) <= 0) {
      toast.error('Enter a valid quantity to delete');
      return;
    }
    const qtyToRemove = parseInt(deleteQty);
    if (qtyToRemove > deleteProductItem.quantity) {
      toast.error(`Cannot delete ${qtyToRemove}. Only ${deleteProductItem.quantity} currently in stock.`);
      return;
    }

    const toastId = toast.loading('Removing stock... Please wait ⏳');
    try {
      if (qtyToRemove === deleteProductItem.quantity) {
        await db.deleteProduct(deleteProductItem.id);
        toast.success(`Entire stock removed for ${deleteProductItem.design_number}!`, { id: toastId });
      } else {
        await db.reduceStock(deleteProductItem.id, qtyToRemove);
        toast.success(`Reduced stock by ${qtyToRemove} for ${deleteProductItem.design_number}!`, { id: toastId });
      }
      setDeleteProductItem(null);
      const data = await db.getProducts(user.branch_id);
      setProducts(data || []);
    } catch (err) {
      toast.error('Failed to update stock: ' + err.message, { id: toastId });
    }
  };

  const handleDeleteEntireProduct = async () => {
    if (window.confirm(`Delete "${deleteProductItem.design_number}" and remove ALL its stock from inventory? Its sales and purchase history will stay in the reports.`)) {
      const toastId = toast.loading('Deleting product... Please wait ⏳');
      try {
        await db.deleteProduct(deleteProductItem.id);
        toast.success('Entire item deleted successfully!', { id: toastId });
        setDeleteProductItem(null);
        const data = await db.getProducts(user.branch_id);
        setProducts(data || []);
      } catch (err) {
        toast.error('Failed to delete product: ' + err.message, { id: toastId });
      }
    }
  };

  const openEditModal = (product) => {
    setEditProduct(product);
    setEditForm({
      category: product.category,
      gender: product.gender,
      design_number: product.design_number,
      color: product.color,
      size: product.size,
      quantity: product.quantity,
      purchase_price: product.purchase_price,
      selling_price: product.selling_price
    });
  };

  const handleUpdateProduct = async () => {
    if (!editForm.category || !editForm.gender || !editForm.design_number || !editForm.color || !editForm.size || editForm.quantity === '' || editForm.purchase_price === '' || editForm.selling_price === '') {
      toast.error('Please fill in all fields');
      return;
    }
    if (parseInt(editForm.quantity) < 0) {
      toast.error('Quantity cannot be negative');
      return;
    }
    if (parseFloat(editForm.purchase_price) < 0 || parseFloat(editForm.selling_price) < 0) {
      toast.error('Prices cannot be negative');
      return;
    }

    const toastId = toast.loading('Updating product... Please wait ⏳');
    try {
      await db.updateProduct(editProduct.id, {
        category: editForm.category,
        gender: editForm.gender,
        design_number: editForm.design_number,
        color: editForm.color,
        size: editForm.size,
        quantity: parseInt(editForm.quantity),
        purchase_price: parseFloat(editForm.purchase_price),
        selling_price: parseFloat(editForm.selling_price)
      });
      toast.success('Product updated successfully!', { id: toastId });
      setEditProduct(null);
      // Refresh products list
      const data = await db.getProducts(user.branch_id);
      setProducts(data || []);
    } catch (err) {
      toast.error('Failed to update product: ' + err.message, { id: toastId });
    }
  };

  const filtered = products.filter(s => {
    const matchName = (s.design_number + " " + s.category).toLowerCase().includes(searchName.toLowerCase());
    const matchColor = s.color.toLowerCase().includes(searchColor.toLowerCase());
    const matchSize = s.size.toLowerCase().includes(searchSize.toLowerCase());
    return matchName && matchColor && matchSize;
  });

  return (
    <div className="page active" id="inventory-page">
      <div className="page-title">Inventory</div>
      <div className="page-sub">View and manage all current stock</div>
      
      <div className="card" style={{ marginBottom: '24px' }}>
        <div style={{ display: 'flex', gap: '16px', alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <div className="form-group" style={{ flex: '1 1 200px' }}>
            <label>Design Number / Name</label>
            <input 
              type="text" 
              placeholder="e.g. 101 or Shirt" 
              value={searchName}
              onChange={e => setSearchName(e.target.value)}
            />
          </div>
          <div className="form-group" style={{ flex: '1 1 150px' }}>
            <label>Color</label>
            <input 
              type="text" 
              placeholder="e.g. BLUE" 
              value={searchColor}
              onChange={e => setSearchColor(e.target.value)}
            />
          </div>
          <div className="form-group" style={{ flex: '1 1 150px' }}>
            <label>Size</label>
            <input 
              type="text" 
              placeholder="e.g. 80" 
              value={searchSize}
              onChange={e => setSearchSize(e.target.value)}
            />
          </div>
          <div className="form-group" style={{ flex: '0 0 auto' }}>
            <label>Branch</label>
            <select disabled>
              <option value="">{user?.branch?.name}</option>
            </select>
          </div>
        </div>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Design #</th>
              <th>Category</th>
              <th>Gender</th>
              <th>Color</th>
              <th>Size</th>
              <th>Qty</th>
              <th>Buy Price</th>
              <th>Sell Price</th>
              <th>Branch</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              [...Array(5)].map((_, i) => (
                <tr key={`skel-${i}`}>
                  <td colSpan="11" style={{ padding: '8px 16px' }}>
                    <div className="skeleton skeleton-table-row" style={{ marginBottom: 0 }}></div>
                  </td>
                </tr>
              ))
            ) : filtered.length === 0 ? (
              <tr><td colSpan="11" style={{ textAlign: 'center', color: '#aaa', padding: '24px' }}>No products found</td></tr>
            ) : (
              filtered.map(s => (
                <tr key={s.id}>
                  <td><strong>{s.design_number}</strong></td>
                  <td>{s.category}</td>
                  <td>{s.gender}</td>
                  <td>{s.color}</td>
                  <td>{s.size}</td>
                  <td>
                    <strong>{s.quantity}</strong> {s.quantity < 5 && <span className="low-stock-badge">LOW</span>}
                  </td>
                  <td><MaskedPrice value={s.purchase_price} /></td>
                  <td>₹{s.selling_price}</td>
                  <td>{user?.branch?.name}</td>
                  <td>
                    <span className={`badge ${s.quantity > 0 ? 'badge-green' : 'badge-red'}`} style={{ fontWeight: 600 }}>
                      {s.quantity > 0 ? 'In Stock' : 'Out of Stock'}
                    </span>
                  </td>
                  <td style={{ display: 'flex', gap: '6px' }}>
                    <button className="btn btn-primary" style={{ padding: '6px 12px', fontSize: '10px' }} onClick={() => openEditModal(s)}>
                      ✏️ EDIT
                    </button>
                    <button className="btn btn-secondary" style={{ padding: '6px 12px', fontSize: '10px' }} onClick={() => openRestock(s)}>
                      ➕ RESTOCK
                    </button>
                    <button className="btn btn-danger" style={{ padding: '6px 10px', fontSize: '10px', background: 'var(--danger)', color: 'var(--white)', border: 'none', borderRadius: 'var(--radius)', cursor: 'pointer' }} onClick={() => openDeleteModal(s)} title="Delete / Reduce Stock">
                      🗑️ DELETE
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Restock Modal */}
      {restockProduct && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          background: 'rgba(0,0,0,0.5)', zIndex: 1000,
          display: 'flex', alignItems: 'center', justifyContent: 'center'
        }}>
          <div className="card" style={{ width: '400px', margin: 0 }}>
            <div className="section-title">Restock Inventory</div>
            <p style={{ marginBottom: '16px', color: 'var(--text-muted)' }}>
              Restocking: <strong style={{ color: 'var(--dark)' }}>{restockProduct.design_number}</strong> | {restockProduct.color} | {restockProduct.size}
            </p>
            
            <div className="form-group" style={{ marginBottom: '16px' }}>
              <label>Add Quantity</label>
              <input type="number" min="1" value={restockQty} onChange={e => setRestockQty(e.target.value)} placeholder="e.g. 10" />
            </div>
            
            <div className="form-group" style={{ marginBottom: '16px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                <label style={{ margin: 0 }}>New Purchase Price (₹)</label>
                {!isPriceUnlocked && (
                  <button 
                    type="button" 
                    onClick={() => openUnlockModal()} 
                    style={{ background: 'none', border: 'none', color: 'var(--gold-dark)', fontSize: '11px', cursor: 'pointer', textDecoration: 'underline', padding: 0 }}
                  >
                    🔒 Unlock to view
                  </button>
                )}
              </div>
              <input 
                type={isPriceUnlocked ? "number" : "password"} 
                min="0" 
                value={restockPrice} 
                onChange={e => setRestockPrice(e.target.value)} 
                placeholder={!isPriceUnlocked ? "••••••" : "e.g. 250"}
              />
            </div>

            <div className="form-group" style={{ marginBottom: '24px' }}>
              <label>Dealer (Optional)</label>
              <select value={restockDealer} onChange={e => setRestockDealer(e.target.value)}>
                <option value="">Select Dealer...</option>
                {dealers.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </div>
            
            <div style={{ display: 'flex', gap: '12px' }}>
              <button className="btn btn-primary" style={{ flex: 1 }} onClick={handleRestock}>Confirm Restock</button>
              <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => setRestockProduct(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* Delete / Reduce Stock Modal */}
      {deleteProductItem && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          background: 'rgba(0,0,0,0.5)', zIndex: 1000,
          display: 'flex', alignItems: 'center', justifyContent: 'center'
        }}>
          <div className="card" style={{ width: '400px', margin: 0 }}>
            <div className="section-title" style={{ color: 'var(--danger)' }}>🗑️ Reduce or Delete Stock</div>
            <p style={{ marginBottom: '16px', color: 'var(--text-muted)', fontSize: '13px' }}>
              Product: <strong style={{ color: 'var(--dark)' }}>{deleteProductItem.design_number}</strong> | {deleteProductItem.color} | {deleteProductItem.size}
              <br/>
              Current Available Quantity: <strong style={{ color: 'var(--primary)', fontSize: '15px' }}>{deleteProductItem.quantity}</strong>
            </p>
            
            <div className="form-group" style={{ marginBottom: '20px' }}>
              <label>Quantity to Delete / Remove</label>
              <input 
                type="number" 
                min="1" 
                max={deleteProductItem.quantity}
                value={deleteQty} 
                onChange={e => setDeleteQty(e.target.value)} 
                placeholder={`Enter quantity (1 to ${deleteProductItem.quantity})`} 
              />
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                Entering {deleteProductItem.quantity} will completely remove this item from inventory. Its purchase history stays in the reports.
              </span>
            </div>
            
            <div style={{ display: 'flex', gap: '10px', marginBottom: '12px' }}>
              <button className="btn btn-danger" style={{ flex: 1, background: 'var(--danger)', color: 'var(--white)', border: 'none' }} onClick={handleConfirmDeleteStock}>
                Confirm Removal
              </button>
              <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => setDeleteProductItem(null)}>
                Cancel
              </button>
            </div>

            <div style={{ borderTop: '1px solid var(--border)', paddingTop: '12px', textAlign: 'center' }}>
              <button 
                onClick={handleDeleteEntireProduct} 
                style={{ background: 'none', border: 'none', color: '#dc2626', fontSize: '12px', textDecoration: 'underline', cursor: 'pointer', fontWeight: '600' }}
              >
                ⚠ Delete Entire Product
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Edit Product Modal */}
      {editProduct && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          background: 'rgba(0,0,0,0.5)', zIndex: 1000,
          display: 'flex', alignItems: 'center', justifyContent: 'center'
        }}>
          <div className="card" style={{ width: '550px', margin: 0, maxHeight: '90vh', overflowY: 'auto' }}>
            <div className="section-title">Edit Product Details</div>
            <p style={{ marginBottom: '16px', color: 'var(--text-muted)' }}>
              Barcode: <strong style={{ color: 'var(--dark)' }}>{editProduct.barcode}</strong>
            </p>
            
            <div className="form-grid" style={{ gridTemplateColumns: '1fr 1fr', gap: '16px', marginBottom: '24px' }}>
              <div className="form-group">
                <label>Design Number</label>
                <input 
                  type="text" 
                  value={editForm.design_number} 
                  disabled
                  style={{ opacity: 0.7, cursor: 'not-allowed' }}
                />
              </div>

              <div className="form-group">
                <label>Category</label>
                <select 
                  value={editForm.category} 
                  disabled
                  style={{ opacity: 0.7, cursor: 'not-allowed' }}
                >
                  <option value="">Select category</option>
                  {categories.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>

              <div className="form-group">
                <label>Gender</label>
                <select 
                  value={editForm.gender} 
                  disabled
                  style={{ opacity: 0.7, cursor: 'not-allowed' }}
                >
                  <option value="">Select gender</option>
                  <option value="Boy">Boy</option>
                  <option value="Girl">Girl</option>
                  <option value="Unisex">Unisex</option>
                </select>
              </div>

              <div className="form-group">
                <label>Color</label>
                <input 
                  type="text" 
                  value={editForm.color} 
                  disabled
                  style={{ opacity: 0.7, cursor: 'not-allowed' }}
                />
              </div>

              <div className="form-group">
                <label>Size</label>
                <select 
                  value={editForm.size} 
                  onChange={e => setEditForm({ ...editForm, size: e.target.value })}
                >
                  <option value="">Select size</option>
                  {sizes.map(s => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>

              <div className="form-group">
                <label>Current Stock (Qty)</label>
                <input 
                  type="number" 
                  min="0" 
                  value={editForm.quantity} 
                  onChange={e => setEditForm({ ...editForm, quantity: e.target.value })} 
                />
              </div>

              <div className="form-group">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                  <label style={{ margin: 0 }}>Purchase Price (₹)</label>
                  {!isPriceUnlocked && (
                    <button 
                      type="button" 
                      onClick={() => openUnlockModal()} 
                      style={{ background: 'none', border: 'none', color: 'var(--gold-dark)', fontSize: '11px', cursor: 'pointer', textDecoration: 'underline', padding: 0 }}
                    >
                      🔒 Unlock
                    </button>
                  )}
                </div>
                <input 
                  type={isPriceUnlocked ? "number" : "password"} 
                  min="0" 
                  step="0.01" 
                  value={editForm.purchase_price} 
                  onChange={e => setEditForm({ ...editForm, purchase_price: e.target.value })} 
                  placeholder={!isPriceUnlocked ? "••••••" : "0"}
                />
              </div>

              <div className="form-group">
                <label>Selling Price (₹)</label>
                <input 
                  type="number" 
                  min="0" 
                  step="0.01" 
                  value={editForm.selling_price} 
                  onChange={e => setEditForm({ ...editForm, selling_price: e.target.value })} 
                />
              </div>
            </div>
            
            <div style={{ display: 'flex', gap: '12px' }}>
              <button className="btn btn-primary" style={{ flex: 1 }} onClick={handleUpdateProduct}>Save Changes</button>
              <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => setEditProduct(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Inventory;
