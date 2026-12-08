/* ============================================================
   Ohio Chinese Opera Association — JavaScript
   - Navbar scroll + mobile toggle
   - Particle animation
   - Scroll-triggered card animations
   - Gallery render & filter
   - Lightbox
   - Contact form
   - Language toggle
   ============================================================ */

if ((location.hostname === 'localhost' || location.hostname === '127.0.0.1') && location.port === '3000') {
    document.getElementById('ticketCheckout').hidden = true;
    document.getElementById('sandboxCheckout').hidden = false;
    document.getElementById('legacySandbox').hidden = false;
    document.getElementById('hostedSandboxCheckout').hidden = false;
    if (location.hostname === '127.0.0.1') {
        document.getElementById('hostedStatus').textContent = 'Open http://localhost:3000/ to use Square sandbox. / 请使用 localhost:3000 打开 Square 沙盒。';
        document.getElementById('paymentStatus').textContent = 'Open http://localhost:3000/ to use Square sandbox. / 请使用 localhost:3000 打开 Square 沙盒。';
    } else {
        const hostedScript = document.createElement('script');
        hostedScript.src = 'sandbox-hosted.js';
        hostedScript.onerror = () => {
            document.getElementById('hostedStatus').textContent = 'Unable to load checkout. / 无法加载付款页面。';
        };
        document.body.appendChild(hostedScript);
        const squareScript = document.createElement('script');
        squareScript.src = 'https://sandbox.web.squarecdn.com/v1/square.js';
        squareScript.onload = () => {
            const checkoutScript = document.createElement('script');
            checkoutScript.src = 'sandbox-ticket.js';
            checkoutScript.onerror = () => {
                document.getElementById('paymentStatus').textContent = 'Unable to load checkout. / 无法加载付款页面。';
            };
            document.body.appendChild(checkoutScript);
        };
        squareScript.onerror = () => {
            document.getElementById('paymentStatus').textContent = 'Unable to load Square sandbox. Check your connection. / 无法加载 Square 沙盒，请检查网络。';
        };
        document.body.appendChild(squareScript);
    }
} else {
    window.initializeTicketCheckout({
        prefix: 'ticket', formId: 'ticketForm', totalId: 'ticketTotalLive',
        configEndpoint: '/api/checkout-config', paymentEndpoint: '/api/payment-link',
        cancelEndpoint: '/api/payment-link/cancel',
        couponEndpoint: '/api/coupon-check',
        adultCents: 3000, childCents: 2000, storageKey: 'ocoa-ticket-checkout'
    });
}

// ---- Navbar ----
const navbar    = document.getElementById('navbar');
const navToggle = document.getElementById('navToggle');
const navLinks  = document.getElementById('navLinks');

window.addEventListener('scroll', () => {
    navbar.classList.toggle('scrolled', window.scrollY > 60);
}, { passive: true });

navToggle.addEventListener('click', () => {
    const open = navLinks.classList.toggle('open');
    navToggle.setAttribute('aria-expanded', open);
    navToggle.innerHTML = open ? '✕' : '&#9776;';
    document.body.style.overflow = open ? 'hidden' : '';
});

navLinks.addEventListener('click', e => {
    if (e.target.closest('a')) {
        navLinks.classList.remove('open');
        navToggle.setAttribute('aria-expanded', 'false');
        navToggle.innerHTML = '&#9776;';
        document.body.style.overflow = '';
    }
});

// ---- Particles ----
(function initParticles() {
    const container = document.getElementById('particles');
    if (!container) return;
    for (let i = 0; i < 28; i++) {
        const p = document.createElement('div');
        p.className = 'particle';
        const size = Math.random() * 4 + 2;
        p.style.cssText = `
            width: ${size}px;
            height: ${size}px;
            left: ${Math.random() * 100}%;
            bottom: -${size}px;
            animation-duration: ${Math.random() * 8 + 6}s;
            animation-delay: ${Math.random() * 8}s;
            opacity: ${Math.random() * 0.5 + 0.1};
        `;
        container.appendChild(p);
    }
})();

// ---- Scroll Animations ----
const animObserver = new IntersectionObserver(entries => {
    entries.forEach(entry => {
        if (entry.isIntersecting) {
            const el = entry.target;
            const delay = el.dataset.delay ? parseInt(el.dataset.delay) : 0;
            setTimeout(() => el.classList.add('visible'), delay);
            animObserver.unobserve(el);
        }
    });
}, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });

document.querySelectorAll('.about-card').forEach((el, i) => {
    el.dataset.delay = i * 100;
    animObserver.observe(el);
});

// ---- Active Nav Highlight ----
const sections   = document.querySelectorAll('section[id]');
const navAnchors = document.querySelectorAll('.nav-links a');

window.addEventListener('scroll', () => {
    let current = '';
    sections.forEach(s => {
        if (window.scrollY >= s.offsetTop - 140) current = s.id;
    });
    navAnchors.forEach(a => {
        a.style.color = '';
        if (a.getAttribute('href') === `#${current}`) {
            a.style.color = '#f5c842';
        }
    });
}, { passive: true });

// ---- Gallery Data ----
const galleryData = [
    {
        id: 1, act: 'sleeve',
        url: 'https://lh3.googleusercontent.com/pw/AP1GczNei-Ep4OKVbG5y3iaf7Y0T2xuYhBpJkbJdXEQExHCqtEpXY_vn4PZ9g6XM0-wSKSf7nicWgQR3tOcaytnjJOT3ly2EXULXHdlJRk8idaQPB2VTZHhNAEauomqs1mPieA8ADNSNcWWv39eMqMDTrIM5fA=w1416-h945-s-no-gm',
        titleEn: 'Flowing Sleeve Dance', titleZh: '流水长袖舞',
        subtitleEn: 'Traditional Water Sleeves', subtitleZh: '传统水袖',
        descEn: 'Graceful blue flowing dance with ethereal costumes.',
        descZh: '身着空灵服饰的优美蓝色长袖舞。'
    },
    {
        id: 2, act: 'sleeve',
        url: 'https://lh3.googleusercontent.com/pw/AP1GczPgxgjKmV7ex3nTcwCopYZ8jWfXBQJakJZ24l7GINMkMZxNWf4S8s8U0-Y-svxigpnJf5JGEIfSYfKyMHMLPDQah-b42_ZGEagTXmOOMfvPnUIUjUxqpHJq3BWmv6bz2Ak88dEC2cDO14Co5pcLSN89wA=w1417-h945-s-no-gm',
        titleEn: 'Dynamic Ribbon Dance', titleZh: '长袖如流水',
        subtitleEn: 'Vibrant Movement', subtitleZh: '活力舞动',
        descEn: 'Vibrant movement with long ribbons tracing arcs through the air.',
        descZh: '长长的红绸在空中划出美丽的弧线。'
    },
    {
        id: 3, act: 'lantern',
        url: 'https://lh3.googleusercontent.com/pw/AP1GczNq0IqCRpHNbN4okj5nIsbCfaG0-Ll560udXleUjqz0s8uuRUZjyPgtuBhx0xeeYM_ck1ucZXUPK-M1DqmkmV5hcbb9IrcGWY67tLo54aG_itF7josLEwXMv_u88_n6O581TCKE3pz2_k3JD2D5N3Uhfw=w630-h945-s-no-gm',
        titleEn: 'Red Lantern Dance', titleZh: '红灯笼舞',
        subtitleEn: 'Youth Ensemble', subtitleZh: '少儿合舞',
        descEn: 'Children performing in festive red with traditional lanterns.',
        descZh: '孩子们手持传统红灯笼进行充满节日气息的表演。'
    },
    {
        id: 4, act: 'lantern',
        url: 'https://lh3.googleusercontent.com/pw/AP1GczOx7rBxlci2VqMdGrGwkiFAgqRXHCOvpnRDohDTfOtrRtQhMmGb-4FG1ojEMZ7RaSZ___M_t3jDsep51wE2kpts_wIDPbRBdlqNDDdc5WtcdioKsP6XiZ1rqtO7WSrLJVk0huEcCh2MPjQzxmGlv34xsQ=w1417-h945-s-no-gm',
        titleEn: 'Spring Gala Ensemble', titleZh: '新春大汇演',
        subtitleEn: 'Joyous Celebration', subtitleZh: '欢乐庆典',
        descEn: 'A sea of red against vibrant stage lighting.',
        descZh: '绚丽舞台灯光下的一片红色海洋。'
    },
    {
        id: 5, act: 'fan',
        url: 'https://lh3.googleusercontent.com/pw/AP1GczMeVY-oaBDvtztdK1aIrFIQ7fPpN4j1n--5c45MDihKfjPw7XL_QZ4UGADPc5EPPK2pGu8jQaZf5VUQp82joIgyQL2ZMRykEZBIwXXBGzpqvaxEXp5yhLMMZgqhtFVbpNGpGIJgK7ROg7MrtQ3DDFw8Rw=w1417-h945-s-no-gm',
        titleEn: 'Graceful Fan Dance', titleZh: '扇舞翩翩',
        subtitleEn: 'Traditional Artistry', subtitleZh: '传统技艺',
        descEn: 'Dancers in traditional attire with intricate silk fans.',
        descZh: '身穿传统服饰的舞者手持精美的扇子。'
    },
    {
        id: 6, act: 'fan',
        url: 'https://lh3.googleusercontent.com/pw/AP1GczOrFr21pJHcUMHA93gf_cfCPc8zWC2ytqk5mWlPeGpGnIRzzdqDtYh7aMixaY2S6TDYbZ4yd3oilBmch8PR3Uj_c82Bmz1G2xqX6KCphgPTKlu-wqS3FGJZ1mPs7GVu-z9h_LCgLtuxklqibkxs0T0UBg=w1417-h945-s-no-gm',
        titleEn: 'Floral Fan Dance', titleZh: '扇动春风',
        subtitleEn: 'Spring Blooming', subtitleZh: '春日绽放',
        descEn: 'Elegant group dance with pink floral motifs.',
        descZh: '带有粉色花朵图案的优雅群舞。'
    },
    // Local gala photos
    {
        id: 7, act: 'gala',
        url: 'assets/fb_1.jpg',
        titleEn: '2026 CNY Gala', titleZh: '2026新春晚会',
        subtitleEn: 'Year of the Horse', subtitleZh: '马年',
        descEn: 'Highlights from the 2026 Chinese New Year Gala.',
        descZh: '2026年中国新年晚会精彩回顾。'
    },
    {
        id: 8, act: 'gala',
        url: 'assets/fb_2.jpg',
        titleEn: '2026 CNY Gala', titleZh: '2026新春晚会',
        subtitleEn: 'Year of the Horse', subtitleZh: '马年',
        descEn: 'Highlights from the 2026 Chinese New Year Gala.',
        descZh: '2026年中国新年晚会精彩回顾。'
    },
    {
        id: 9, act: 'gala',
        url: 'assets/fb_5.jpg',
        titleEn: '2026 CNY Gala', titleZh: '2026新春晚会',
        subtitleEn: 'Year of the Horse', subtitleZh: '马年',
        descEn: 'Highlights from the 2026 Chinese New Year Gala.',
        descZh: '2026年中国新年晚会精彩回顾。'
    },
];

// ---- Gallery Render ----
const galleryGrid = document.getElementById('galleryGrid');
let currentFilter     = 'all';
let currentLightboxIdx = -1;
let filteredItems      = [...galleryData];

function getItems(filter) {
    return filter === 'all' ? galleryData : galleryData.filter(i => i.act === filter);
}

function renderGallery(filter) {
    filteredItems = getItems(filter);
    galleryGrid.innerHTML = '';
    filteredItems.forEach((item, idx) => {
        const el = document.createElement('div');
        el.className = 'gallery-item';
        el.dataset.act = item.act;
        el.dataset.index = idx;
        el.setAttribute('role', 'button');
        el.setAttribute('tabindex', '0');
        el.setAttribute('aria-label', `${item.titleEn} — ${item.titleZh}`);
        el.innerHTML = `
            <div class="gallery-item-inner">
                <img src="${item.url}" alt="${item.titleEn}" loading="lazy" />
            </div>
            <div class="gallery-overlay">
                <div>
                    <div class="gallery-overlay-title">
                        <span class="lang-zh">${item.titleZh}</span>
                        <span class="lang-en">${item.titleEn}</span>
                    </div>
                    <div class="gallery-overlay-sub">
                        <span class="lang-zh">${item.subtitleZh}</span>
                        <span class="lang-en">${item.subtitleEn}</span>
                    </div>
                </div>
            </div>
        `;
        el.addEventListener('click', () => openLightbox(idx));
        el.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') openLightbox(idx);
        });
        galleryGrid.appendChild(el);
        // Re-apply language class for dynamically injected spans
        const lang = document.body.classList.contains('lang-zh') ? 'zh' : 'en';
        el.querySelectorAll(`.lang-${lang === 'zh' ? 'en' : 'zh'}`).forEach(s => s.style.display = 'none');
    });
}

renderGallery('all');

document.querySelectorAll('.filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        currentFilter = btn.dataset.filter;
        renderGallery(currentFilter);
    });
});

// ---- Lightbox ----
const lightbox         = document.getElementById('lightbox');
const lightboxClose    = document.getElementById('lightboxClose');
const lightboxPrev     = document.getElementById('lightboxPrev');
const lightboxNext     = document.getElementById('lightboxNext');
const lightboxPlaceholder = document.getElementById('lightboxPlaceholder');
const lightboxCaption  = document.getElementById('lightboxCaption');

function openLightbox(idx) {
    currentLightboxIdx = idx;
    updateLightbox();
    lightbox.classList.add('open');
    document.body.style.overflow = 'hidden';
    lightboxClose.focus();
}

function closeLightbox() {
    lightbox.classList.remove('open');
    document.body.style.overflow = '';
    currentLightboxIdx = -1;
}

function updateLightbox() {
    const item = filteredItems[currentLightboxIdx];
    if (!item) return;
    const lang = document.body.classList.contains('lang-zh') ? 'zh' : 'en';
    lightboxPlaceholder.innerHTML = `
        <div style="background:#000; width:100%; height:100%; display:flex; flex-direction:column;">
            <div style="flex:1; display:flex; align-items:center; justify-content:center; padding:20px;">
                <img src="${item.url}" alt="${item.titleEn}"
                    style="max-height:70vh; max-width:100%; object-fit:contain; border:1px solid rgba(255,255,255,0.08); border-radius:8px;" />
            </div>
            <div style="padding:20px 28px; background:var(--dark-card);">
                <div style="font-family:var(--font-zh); font-size:1.4rem; font-weight:900; color:var(--white); margin-bottom:4px;">
                    ${lang === 'zh' ? item.titleZh : item.titleEn}
                </div>
                <div style="font-size:0.85rem; color:var(--gold-light); letter-spacing:0.1em; margin-bottom:10px; text-transform:uppercase;">
                    ${lang === 'zh' ? item.subtitleZh : item.subtitleEn}
                </div>
                <div style="font-size:0.9rem; color:var(--text-muted); line-height:1.6;">
                    ${lang === 'zh' ? item.descZh : item.descEn}
                </div>
            </div>
        </div>
    `;
    lightboxCaption.textContent = `${currentLightboxIdx + 1} / ${filteredItems.length}`;
}

function prevPhoto() {
    currentLightboxIdx = (currentLightboxIdx - 1 + filteredItems.length) % filteredItems.length;
    updateLightbox();
}
function nextPhoto() {
    currentLightboxIdx = (currentLightboxIdx + 1) % filteredItems.length;
    updateLightbox();
}

lightboxClose.addEventListener('click', closeLightbox);
lightboxPrev.addEventListener('click', prevPhoto);
lightboxNext.addEventListener('click', nextPhoto);
lightbox.addEventListener('click', e => { if (e.target === lightbox) closeLightbox(); });
document.addEventListener('keydown', e => {
    if (!lightbox.classList.contains('open')) return;
    if (e.key === 'Escape')     closeLightbox();
    if (e.key === 'ArrowLeft')  prevPhoto();
    if (e.key === 'ArrowRight') nextPhoto();
});

// ---- Contact Form ----
const contactForm = document.getElementById('contactForm');
const formSuccess = document.getElementById('formSuccess');

if (contactForm) {
    contactForm.addEventListener('submit', e => {
        e.preventDefault();
        formSuccess.style.display = 'block';
        contactForm.reset();
        setTimeout(() => { formSuccess.style.display = 'none'; }, 5000);
    });
}

// ---- Language Toggle ----
const langToggleBtn = document.getElementById('langToggle');

if (langToggleBtn) {
    langToggleBtn.addEventListener('click', () => {
        const isEn = document.body.classList.contains('lang-en');
        document.body.classList.replace(
            isEn ? 'lang-en' : 'lang-zh',
            isEn ? 'lang-zh' : 'lang-en'
        );
        localStorage.setItem('ocoa-lang', isEn ? 'zh' : 'en');
        // Re-render gallery to update dynamically injected spans
        renderGallery(currentFilter);
    });
}
