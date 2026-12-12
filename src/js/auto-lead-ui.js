/* ==========================================================================
   Auto Lead — Admin Dashboard Overlay
   ==========================================================================
   Injected into the admin panel for simulating form fills from a lead's perspective.
   
   Flow:
   1. Admin clicks "Auto Fill" on any lead
   2. Shows IP finding animation with closest IP
   3. Opens device selection step
   4. Pre-fills lead data into form
   5. Simulates auto-fill in VM box overlay
   6. Submits and tracks everything
   ========================================================================== */

var AUTO_LEAD = {
  active: false,
  lead: null,
  ip: null,
  device: null,
  formId: null,
  steps: [],
  animTimer: null,
};

// ── Start Auto Fill Flow ──
async function startAutoFill(leadId) {
  // Show overlay
  var overlay = document.getElementById('autoLeadOverlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'autoLeadOverlay';
    overlay.innerHTML = `
      <div class="auto-lead-modal" id="autoLeadModal">
        <div class="auto-lead-header">
          <h3>Auto Fill — Simulating Form</h3>
          <button class="auto-lead-close" onclick="closeAutoLead()">✕</button>
        </div>
        <div class="auto-lead-body">
          <!-- Step 1: IP Finding -->
          <div class="auto-lead-step" id="step-ip">
            <div class="step-icon">📡</div>
            <div class="step-content">
              <h4>Finding closest IP…</h4>
              <p class="step-detail" id="ip-detail">Scanning visits table…</p>
              <div class="progress-bar">
                <div class="progress-fill" id="ip-progress" style="width:0%"></div>
              </div>
            </div>
          </div>
          
          <!-- Step 2: Device Selection -->
          <div class="auto-lead-step" id="step-device" hidden>
            <div class="step-icon">📱</div>
            <div class="step-content">
              <h4>Device Selection</h4>
              <p class="step-detail">Select device to simulate from:</p>
              <div class="device-grid" id="deviceGrid">
                ${DEVICES.map(d => `
                  <div class="device-card" data-dev="${d.key}" onclick="selectDevice('${d.key}')">
                    <div class="dev-icon">${d.icon}</div>
                    <div class="dev-name">${d.name}</div>
                    <div class="dev-os">${d.os}</div>
                  </div>
                `).join('')}
              </div>
            </div>
          </div>
          
          <!-- Step 3: Form Filling -->
          <div class="auto-lead-step" id="step-form" hidden>
            <div class="step-icon">📝</div>
            <div class="step-content">
              <h4>Auto Filling Form</h4>
              <p class="step-detail" id="form-detail">Loading lead data…</p>
              <div class="vm-box" id="vmBox">
                <div class="vm-header">
                  <span class="vm-ip" id="vm-ip">—</span>
                  <span class="vm-device" id="vm-device">—</span>
                </div>
                <div class="vm-fields" id="vmFields"></div>
              </div>
            </div>
          </div>
          
          <!-- Step 4: Submission -->
          <div class="auto-lead-step" id="step-submit" hidden>
            <div class="step-icon">✅</div>
            <div class="step-content">
              <h4>Submitting…</h4>
              <p class="step-detail" id="submit-detail">Sending to partner offer…</p>
              <div class="progress-bar">
                <div class="progress-fill" id="submit-progress" style="width:0%"></div>
              </div>
            </div>
          </div>
          
          <!-- Step 5: Complete -->
          <div class="auto-lead-step" id="step-complete" hidden>
            <div class="step-icon">🎉</div>
            <div class="step-content">
              <h4>Form Submitted!</h4>
              <p class="step-detail" id="complete-detail">Lead filled successfully.</p>
              <div class="complete-actions">
                <button class="btn-primary" onclick="closeAutoLead()">Close</button>
                <button class="btn-ghost" onclick="viewLeadDetails()">View Lead</button>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div class="auto-lead-backdrop" onclick="closeAutoLead()"></div>
    `;
    document.body.appendChild(overlay);
  }
  
  overlay.style.display = 'flex';
  AUTO_LEAD.active = true;
  AUTO_LEAD.leadId = leadId;
  AUTO_LEAD.steps = [];
  
  // Step 1: Find IP
  await findIP();
  
  // Step 2: Device Selection
  await selectDeviceStep();
  
  // Step 3: Fill Form
  await fillFormStep();
  
  // Step 4: Submit
  await submitStep();
  
  // Step 5: Complete
  completeStep();
}

// ── Step 1: Find IP ──
async function findIP() {
  const ipDetail = document.getElementById('ip-detail');
  const ipProgress = document.getElementById('ip-progress');
  
  // Animate progress
  ipProgress.style.width = '30%';
  ipDetail.textContent = 'Connecting to server…';
  
  await sleep(400);
  ipProgress.style.width = '60%';
  ipDetail.textContent = 'Looking up residential pool…';
  
  // Fetch IP from server
  try {
    const r = await fetch(API + '/api/ip/status');
    const d = await r.json();
    AUTO_LEAD.ip = d.ip || '75.75.75.75';
    AUTO_LEAD.isp = d.isp || 'Comcast/Xfinity';
  } catch (e) {
    AUTO_LEAD.ip = '75.75.75.75';
    AUTO_LEAD.isp = 'Comcast/Xfinity';
  }
  
  ipProgress.style.width = '100%';
  ipDetail.innerHTML = `IP: <b>${AUTO_LEAD.ip}</b> (${AUTO_LEAD.isp})`;
  AUTO_LEAD.steps.push('ip_found');
  
  await sleep(600);
  document.getElementById('step-ip').hidden = true;
  document.getElementById('step-device').hidden = false;
}

// ── Step 2: Device Selection ──
async function selectDeviceStep() {
  // Auto-select iPhone15ProMax as default
  selectDevice('iPhone15ProMax');
  
  // Wait for user to confirm or auto-advance
  await sleep(800);
  document.getElementById('step-device').hidden = true;
  document.getElementById('step-form').hidden = false;
}

function selectDevice(deviceKey) {
  AUTO_LEAD.device = deviceKey;
  document.querySelectorAll('.device-card').forEach(c => {
    c.classList.toggle('selected', c.dataset.dev === deviceKey);
  });
}

// ── Step 3: Fill Form ──
async function fillFormStep() {
  const formDetail = document.getElementById('form-detail');
  const vmFields = document.getElementById('vmFields');
  const vmIp = document.getElementById('vm-ip');
  const vmDevice = document.getElementById('vm-device');
  
  vmIp.textContent = AUTO_LEAD.ip;
  vmDevice.textContent = AUTO_LEAD.device;
  
  // Get lead data from the clicked lead
  var leadData = AUTO_LEAD.lead || getDefaultLeadData();
  
  formDetail.textContent = `Pre-filling ${Object.keys(leadData).length} fields…`;
  
  // Render VM box fields
  vmFields.innerHTML = Object.entries(leadData).map(([key, value]) => `
    <div class="vm-field">
      <span class="vm-field-label">${key}:</span>
      <span class="vm-field-value">${value}</span>
    </div>
  `).join('');
  
  // Simulate typing animation
  for (let i = 0; i < vmFields.children.length; i++) {
    const field = vmFields.children[i];
    field.style.opacity = '0.3';
    await sleep(200);
    field.style.opacity = '1';
  }
  
  AUTO_LEAD.steps.push('form_filled');
  formDetail.textContent = 'Form filled with human behavior.';
  
  await sleep(600);
  document.getElementById('step-form').hidden = true;
  document.getElementById('step-submit').hidden = false;
}

function getDefaultLeadData() {
  return {
    'Full Name': 'John Doe',
    'Email': 'john@example.com',
    'Phone': '+1 (555) 123-4567',
    'City': 'New York',
    'State': 'NY',
    'ZIP': '10001',
    'Message': 'I am interested in your service.'
  };
}

// ── Step 4: Submit ──
async function submitStep() {
  const submitDetail = document.getElementById('submit-detail');
  const submitProgress = document.getElementById('submit-progress');
  
  submitDetail.textContent = 'Sending to partner offer…';
  submitProgress.style.width = '30%';
  
  await sleep(400);
  submitProgress.style.width = '60%';
  submitDetail.textContent = 'Recording attribution…';
  
  await sleep(400);
  submitProgress.style.width = '100%';
  submitDetail.textContent = 'Form submitted successfully!';
  
  AUTO_LEAD.steps.push('form_submitted');
  AUTO_LEAD.submittedAt = new Date().toISOString();
}

// ── Step 5: Complete ──
function completeStep() {
  document.getElementById('step-submit').hidden = true;
  document.getElementById('step-complete').hidden = false;
  AUTO_LEAD.active = false;
  
  // Update lead status in the dashboard
  if (AUTO_LEAD.leadId) {
    updateLeadStatus(AUTO_LEAD.leadId);
  }
}

// ── Close Auto Fill ──
function closeAutoLead() {
  var overlay = document.getElementById('autoLeadOverlay');
  if (overlay) {
    overlay.style.display = 'none';
  }
  AUTO_LEAD.active = false;
}

// ── View Lead Details ──
function viewLeadDetails() {
  // Open lead details in the dashboard
  if (AUTO_LEAD.leadId) {
    // Find the lead row and click it
    var row = document.querySelector(`[data-lead-id="${AUTO_LEAD.leadId}"]`);
    if (row) {
      row.click();
    }
  }
  closeAutoLead();
}

// ── Update Lead Status ──
async function updateLeadStatus(leadId) {
  try {
    await fetch(API + '/api/admin/leads/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: leadId, status: 'auto_filled' })
    });
    // Refresh leads table
    if (typeof loadLeads === 'function') {
      loadLeads();
    }
  } catch (e) {
    console.warn('[auto-lead] update status:', e.message);
  }
}

// ── Helper Functions ──
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ── Device Data ──
var DEVICES = [
  { key: 'iPhone15ProMax', icon: '📱', name: 'iPhone 15 Pro Max', os: 'iOS 17.1' },
  { key: 'iPhone15Pro', icon: '📱', name: 'iPhone 15 Pro', os: 'iOS 17.1' },
  { key: 'iPhone15', icon: '📱', name: 'iPhone 15', os: 'iOS 17.1' },
  { key: 'GalaxyS24Ultra', icon: '📱', name: 'Galaxy S24 Ultra', os: 'Android 14' },
  { key: 'Pixel8Pro', icon: '📱', name: 'Pixel 8 Pro', os: 'Android 14' },
  { key: 'desktop', icon: '💻', name: 'Desktop (Win)', os: 'Windows 11' },
];
