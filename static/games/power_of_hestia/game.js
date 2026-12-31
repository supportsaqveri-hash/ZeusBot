/* POWER OF HYSTIA — embedded media loader. */
(() => {
    'use strict';
    const assets = window.HYSTIA_ASSETS || {};
    window.HYSTIA_ASSET = function (name) {
        const value = assets[name];
        if (!value) {
            console.error('Hystia asset missing from config.js:', name);
            return '';
        }
        return value;
    };
    document.querySelectorAll('[data-asset]').forEach((element) => {
        element.src = window.HYSTIA_ASSET(element.getAttribute('data-asset'));
        element.removeAttribute('data-asset');
    });
    document.querySelectorAll('[data-audio-asset]').forEach((element) => {
        element.src = window.HYSTIA_ASSET(element.getAttribute('data-audio-asset'));
        element.removeAttribute('data-audio-asset');
    });
    document.documentElement.style.setProperty('--spin-image', `url("${window.HYSTIA_ASSET('spin.png')}")`);
})();


/* ===== MODULE 1: Telegram / lobby / API bridge ===== */
/* Hystia <-> Telegram / lobby integration adapter.
 * A production spin must be generated and settled by the server, never by the browser.
 */
(() => {
    'use strict';

    const config = window.HYSTIA_CONFIG || {};
    const telegram = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
    const isEmbedded = window.parent && window.parent !== window;
    const apiBase = String(config.apiBaseUrl || '').replace(/\/+$/, '');
    let inferredParentOrigin = window.location.origin;
    if (document.referrer) {
        try { inferredParentOrigin = new URL(document.referrer).origin; } catch (_) { /* use same-origin fallback */ }
    }
    const parentOrigin = config.parentOrigin || inferredParentOrigin;
    const pending = new Map();
    let requestSequence = 0;
    let initialized = false;
    let initializationPromise = null;
    let balance = Number.isFinite(Number(config.initialBalance)) ? Math.max(0, Number(config.initialBalance)) : 0;
    let bonusSupported = false;

    if (telegram) {
        try {
            telegram.ready();
            telegram.expand();
            if (typeof telegram.setHeaderColor === 'function') telegram.setHeaderColor('#071226');
            if (typeof telegram.setBackgroundColor === 'function') telegram.setBackgroundColor('#071226');
        } catch (error) {
            console.warn('Hystia: Telegram WebApp initialization was limited.', error);
        }
    }

    function emitBalance(nextBalance, source) {
        const value = Number(nextBalance);
        if (!Number.isFinite(value) || value < 0) return;
        balance = value;
        window.dispatchEvent(new CustomEvent('hystia:balance', {
            detail: { balance, source: source || 'lobby' }
        }));
    }

    function postToParent(type, payload, requestId) {
        if (!isEmbedded) return;
        window.parent.postMessage({
            channel: 'HYSTIA_GAME',
            game: config.gameId || 'hystia',
            type,
            requestId: requestId || null,
            payload: payload || {}
        }, parentOrigin);
    }

    function nextRequestId() {
        requestSequence += 1;
        return `hystia-${Date.now()}-${requestSequence}`;
    }

    function waitForParentReply(requestId, timeoutMs) {
        return new Promise((resolve, reject) => {
            const timeout = window.setTimeout(() => {
                pending.delete(requestId);
                reject(new Error('انتهت مهلة الاتصال باللوبي.'));
            }, timeoutMs || 10000);
            pending.set(requestId, {
                resolve: (value) => { window.clearTimeout(timeout); pending.delete(requestId); resolve(value); },
                reject: (error) => { window.clearTimeout(timeout); pending.delete(requestId); reject(error); }
            });
        });
    }

    window.addEventListener('message', (event) => {
        if (!isEmbedded || event.source !== window.parent || event.origin !== parentOrigin) return;
        const message = event.data;
        if (!message || message.channel !== 'HYSTIA_LOBBY') return;

        if (message.type === 'INIT' && message.payload) {
            emitBalance(message.payload.balance, 'lobby-init');
            bonusSupported = message.payload.bonusSupported === true;
            initialized = true;
            return;
        }

        if (message.type === 'BALANCE_UPDATE' && message.payload) {
            emitBalance(message.payload.balance, 'lobby-update');
            return;
        }

        if ((message.type === 'SPIN_RESULT' || message.type === 'BONUS_PURCHASE_RESULT') && message.requestId && pending.has(message.requestId)) {
            const waiter = pending.get(message.requestId);
            if (message.payload && message.payload.error) {
                waiter.reject(new Error(String(message.payload.error)));
            } else {
                waiter.resolve(message.payload || {});
            }
        }
    });

    function validateBoard(board, description) {
        if (!Array.isArray(board) || board.length !== 5) {
            throw new Error(`استجابة اللعبة غير صالحة: ${description} يجب أن يحتوي على 5 صفوف.`);
        }
        board.forEach((row) => {
            if (!Array.isArray(row) || row.length !== 6 || row.some((symbol) => !allowedSymbols.has(symbol))) {
                throw new Error(`استجابة اللعبة غير صالحة: رموز ${description} غير صحيحة.`);
            }
        });
        return board.map((row) => row.slice());
    }

    const allowedSymbols = new Set([
        'sym_hystia.png', 'sym_red.png', 'sym_cup.png', 'sym_shell.png',
        'sym_ring.png', 'sym_orange.png', 'sym_blue.png', 'sym_green.png',
        'sym_purple.png', 'sym_helmet.png'
    ]);

    function validateSpinResult(result) {
        if (!result || typeof result !== 'object') {
            throw new Error('استجابة اللعبة من الخادم غير صالحة.');
        }
        const board = validateBoard(result.board, 'board');
        const serverBalance = Number(result.balance);
        if (!Number.isFinite(serverBalance) || serverBalance < 0) {
            throw new Error('استجابة اللعبة من الخادم غير صالحة: الرصيد غير صحيح.');
        }
        let multiplierDrops = [];
        if (result.multiplierDrops != null) {
            if (!Array.isArray(result.multiplierDrops) || result.multiplierDrops.length > 8) {
                throw new Error('قائمة المضاعفات المستلمة من الخادم غير صالحة.');
            }
            multiplierDrops = result.multiplierDrops.map((drop) => {
                const value = Number(drop && drop.value);
                const row = Number(drop && drop.row);
                const column = Number(drop && drop.column);
                if (![2, 3, 10, 20].includes(value) || !Number.isInteger(row) || row < 0 || row >= 5 ||
                    !Number.isInteger(column) || column < 0 || column >= 6) {
                    throw new Error('بيانات أحد المضاعفات المستلمة من الخادم غير صالحة.');
                }
                return { value, row, column };
            });
        }
        const dropsTotal = multiplierDrops.reduce((sum, drop) => sum + drop.value, 0);
        const multiplier = result.multiplier == null ? (dropsTotal || 1) : Number(result.multiplier);
        if (!Number.isInteger(multiplier) || multiplier < 1 || multiplier > 100 ||
            (multiplierDrops.length && dropsTotal !== multiplier) ||
            (!multiplierDrops.length && multiplier > 1 && ![2, 3, 10, 20].includes(multiplier))) {
            throw new Error('استجابة اللعبة من الخادم غير صالحة: مجموع المضاعفات غير صحيح.');
        }
        if (!Array.isArray(result.tumbles)) {
            throw new Error('استجابة اللعبة من الخادم غير صالحة: تسلسل الانهيارات مفقود.');
        }

        const tumbles = result.tumbles.map((tumble, index) => {
            if (!tumble || !Array.isArray(tumble.wins)) {
                throw new Error(`بيانات الانهيار رقم ${index + 1} غير صالحة.`);
            }
            const wins = tumble.wins.map((win) => {
                if (!win || !allowedSymbols.has(win.symbol) || win.symbol === 'sym_hystia.png') {
                    throw new Error('رمز الفوز في نتيجة الخادم غير صالح.');
                }
                const count = Number(win.count);
                const payout = Number(win.payout);
                if (!Number.isInteger(count) || count < 8 || !Number.isFinite(payout) || payout < 0) {
                    throw new Error('قيمة الفوز المستلمة من الخادم غير صالحة.');
                }
                if (!Array.isArray(win.positions) || win.positions.length !== count) {
                    throw new Error('أماكن الأحجار الرابحة في نتيجة الخادم غير مكتملة.');
                }
                const positions = win.positions.map((position) => {
                    const row = Number(position && position.row);
                    const column = Number(position && position.column);
                    if (!Number.isInteger(row) || row < 0 || row >= 5 || !Number.isInteger(column) || column < 0 || column >= 6) {
                        throw new Error('إحداثيات الفوز المستلمة من الخادم غير صالحة.');
                    }
                    return { row, column };
                });
                return { symbol: win.symbol, count, payout, positions };
            });
            const nextBoard = wins.length ? validateBoard(tumble.nextBoard, `nextBoard في الانهيار ${index + 1}`) : null;
            return { wins, nextBoard };
        });

        const totalWin = result.totalWin == null
            ? tumbles.reduce((sum, tumble) => sum + tumble.wins.reduce((winSum, win) => winSum + win.payout, 0), 0) * multiplier
            : Number(result.totalWin);
        if (!Number.isFinite(totalWin) || totalWin < 0) {
            throw new Error('إجمالي الربح المستلم من الخادم غير صالح.');
        }

        let multiplierPosition = null;
        if (result.multiplierPosition != null) {
            const row = Number(result.multiplierPosition.row);
            const column = Number(result.multiplierPosition.column);
            if (!Number.isInteger(row) || row < 0 || row >= 5 || !Number.isInteger(column) || column < 0 || column >= 6) {
                throw new Error('مكان هبوط المضاعف المستلم من الخادم غير صالح.');
            }
            multiplierPosition = { row, column };
        }

        const bonusSpinsAwarded = result.bonusSpinsAwarded == null ? 0 : Number(result.bonusSpinsAwarded);
        const bonusId = result.bonusId == null ? null : String(result.bonusId);
        if (![0, 15].includes(bonusSpinsAwarded) ||
            (bonusSpinsAwarded === 15 && (!bonusId || !bonusId.trim()))) {
            throw new Error('بيانات تفعيل اللفات المجانية المستلمة من الخادم غير مكتملة.');
        }
        return { ...result, board, balance: serverBalance, multiplier, multiplierDrops, totalWin, tumbles, multiplierPosition, bonusSpinsAwarded, bonusId };
    }

    async function apiRequest(path, payload) {
        const url = `${apiBase}${path}`;
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            cache: 'no-store',
            body: JSON.stringify({
                ...payload,
                gameId: config.gameId || 'hystia',
                initData: telegram ? telegram.initData : ''
            })
        });
        let data = {};
        try { data = await response.json(); } catch (_) { /* handled below */ }
        if (!response.ok) {
            throw new Error(data.message || `فشل الاتصال بالخادم (${response.status}).`);
        }
        return data;
    }

    function initialize() {
        if (initialized) {
            return Promise.resolve({ balance, authoritative: Boolean(apiBase || isEmbedded), bonusSupported, mode: apiBase ? 'api' : (isEmbedded ? 'lobby' : 'local') });
        }
        if (initializationPromise) return initializationPromise;

        initializationPromise = (async () => {
            if (apiBase) {
                const session = await apiRequest(config.sessionPath || '/api/games/hystia/session', {});
                if (!Number.isFinite(Number(session.balance)) || Number(session.balance) < 0) {
                    throw new Error('الخادم لم يُرجع رصيداً صالحاً.');
                }
                emitBalance(session.balance, 'api-session');
                bonusSupported = session.bonusSupported === true;
                initialized = true;
                return { balance, authoritative: true, bonusSupported, mode: 'api' };
            }

            if (isEmbedded) {
                return new Promise((resolve) => {
                    const onBalance = (event) => {
                        initialized = true;
                        resolve({ balance: event.detail.balance, authoritative: true, bonusSupported, mode: 'lobby' });
                    };
                    window.addEventListener('hystia:balance', onBalance, { once: true });
                    postToParent('READY', { gameId: config.gameId || 'hystia' });
                    window.setTimeout(() => {
                        window.removeEventListener('hystia:balance', onBalance);
                        initialized = true;
                        resolve({ balance, authoritative: true, bonusSupported, mode: 'lobby' });
                    }, 1800);
                });
            }

            initialized = true;
            bonusSupported = true;
            return { balance, authoritative: false, bonusSupported, mode: 'local' };
        })();

        return initializationPromise;
    }

    async function requestSpin(bet, options) {
        if (!initialized) await initialize();
        const stake = Number(bet);
        const spinOptions = options || {};
        if (!Number.isFinite(stake) || stake <= 0) throw new Error('قيمة الرهان غير صالحة.');
        if (spinOptions.bonusSpin === true && !bonusSupported) throw new Error('نظام اللفات المجانية غير مفعّل على الخادم.');

        if (apiBase) {
            const result = await apiRequest(config.spinPath || '/api/games/hystia/spin', {
                bet: stake, bonusSpin: spinOptions.bonusSpin === true, bonusId: spinOptions.bonusId || null
            });
            const validated = validateSpinResult(result);
            emitBalance(validated.balance, 'api-spin');
            return validated;
        }

        if (isEmbedded) {
            const requestId = nextRequestId();
            const reply = waitForParentReply(requestId, 12000);
            postToParent('SPIN_REQUEST', { bet: stake, bonusSpin: spinOptions.bonusSpin === true, bonusId: spinOptions.bonusId || null }, requestId);
            const result = validateSpinResult(await reply);
            emitBalance(result.balance, 'lobby-spin');
            return result;
        }

        return null;
    }

    async function purchaseBonus(price, bet) {
        if (!bonusSupported) throw new Error('نظام شراء البونص غير مفعّل على الخادم.');
        const cost = Number(price);
        const stake = Number(bet);
        if (!Number.isFinite(cost) || cost <= 0 || !Number.isFinite(stake) || stake <= 0) {
            throw new Error('بيانات شراء البونص غير صالحة.');
        }
        let result;
        if (apiBase) {
            result = await apiRequest(config.bonusPurchasePath || '/api/games/hystia/bonus/purchase', { price: cost, bet: stake, spins: 15 });
        } else if (isEmbedded) {
            const requestId = nextRequestId();
            const reply = waitForParentReply(requestId, 12000);
            postToParent('BONUS_PURCHASE_REQUEST', { price: cost, bet: stake, spins: 15 }, requestId);
            result = await reply;
        } else {
            throw new Error('شراء البونص غير متاح في هذا النمط.');
        }
        const nextBalance = Number(result && result.balance);
        if (!Number.isFinite(nextBalance) || nextBalance < 0 || result.bonusSpinsAwarded !== 15 || !result.bonusId) {
            throw new Error('تأكيد شراء البونص من الخادم غير مكتمل.');
        }
        emitBalance(nextBalance, 'bonus-purchase');
        return { balance: nextBalance, bonusId: String(result.bonusId), bonusSpinsAwarded: 15 };
    }

    window.HYSTIA_BRIDGE = {
        initialize,
        requestSpin,
        purchaseBonus,
        isBonusSupported: () => bonusSupported,
        getBalance: () => balance,
        isAuthoritative: () => Boolean(apiBase || isEmbedded),
        notifyBalance: (value) => postToParent('BALANCE_CHANGED', { balance: Number(value) })
    };

})();

/* ===== MODULE 2: reels, wins, Hestia bonus, multipliers and speed ===== */
(() => {
    'use strict';

    const grid = document.getElementById('slot-grid');
    const spinBtn = document.getElementById('spin-btn');
    const balanceValue = document.getElementById('balance-value');
    const betValue = document.getElementById('bet-value');
    const btnMinus = document.getElementById('btn-minus');
    const btnPlus = document.getElementById('btn-plus');
    const speedBtn = document.getElementById('speed-btn');
    const speedLabel = document.getElementById('speed-label');
    const gameScene = document.getElementById('game-scene');
    const winScreen = document.getElementById('win-screen');
    const winPopup = document.getElementById('win-popup');
    const bonusBtn = document.getElementById('bonus-btn');
    const bonusIntro = document.getElementById('bonus-intro');
    const bonusIntroTitle = document.getElementById('bonus-intro-title');
    const bonusIntroText = document.getElementById('bonus-intro-text');
    const bonusIntroHint = document.getElementById('bonus-intro-hint');
    const bonusBuyModal = document.getElementById('bonus-buy-modal');
    const bonusBuyPrice = document.getElementById('bonus-buy-price');
    const bonusBuyStatus = document.getElementById('bonus-buy-status');
    const bonusBuyConfirm = document.getElementById('bonus-buy-confirm');
    const bonusBuyCancel = document.getElementById('bonus-buy-cancel');
    const bonusProgress = document.getElementById('bonus-progress');

    if (!grid || !spinBtn || !balanceValue || !betValue || !btnMinus || !btnPlus || !speedBtn || !gameScene) {
        console.error('Hystia: a required game element is missing.');
        return;
    }

    const bridge = window.HYSTIA_BRIDGE || null;
    const config = window.HYSTIA_CONFIG || {};
    const rows = 5;
    const cols = 6;
    const BONUS_SPINS = 15;
    const betLevels = [100, 300, 500, 1000, 1500, 3000, 5000, 10000];
    const validSymbols = [
        'sym_hystia.png', 'sym_red.png', 'sym_cup.png', 'sym_shell.png',
        'sym_ring.png', 'sym_orange.png', 'sym_blue.png', 'sym_green.png',
        'sym_purple.png', 'sym_helmet.png'
    ];

    let balance = Number.isFinite(Number(config.initialBalance)) ? Math.max(0, Number(config.initialBalance)) : 0;
    let currentBet = 300;
    let popupTimeout = null;
    let isSpinning = false;
    let isFast = false;
    let currentMultiplier = 1;
    let currentRoundWin = 0;
    let tumbleDepth = 0;
    let board = [];
    let authoritativeMode = Boolean(bridge && bridge.isAuthoritative());
    let bonusSupported = !authoritativeMode;
    let walletReady = !authoritativeMode;
    let thisSpinIsAuthoritative = false;
    let authoritativeBalance = null;
    let bonusState = null;
    let bonusActive = false;
    let bonusPendingStart = false;
    let bonusSummaryPending = false;
    let bonusSpinsCompleted = 0;
    let bonusSpinsRemaining = 0;
    let bonusBaseBalance = null;
    let bonusWinTotal = 0;

    const paytable = {
        'sym_ring.png': { 8: 750, 10: 3000, 12: 7500 },
        'sym_helmet.png': { 8: 3000, 10: 7500, 12: 15000 },
        'sym_shell.png': { 8: 450, 10: 600, 12: 3600 },
        'sym_cup.png': { 8: 600, 10: 1500, 12: 4500 },
        'sym_orange.png': { 8: 240, 10: 360, 12: 2400 },
        'sym_red.png': { 8: 300, 10: 450, 12: 3000 },
        'sym_blue.png': { 8: 120, 10: 270, 12: 1200 },
        'sym_purple.png': { 8: 150, 10: 300, 12: 1500 },
        'sym_green.png': { 8: 75, 10: 225, 12: 600 }
    };

    const symbolWeights = {
        'sym_green.png': 15,
        'sym_purple.png': 15,
        'sym_red.png': 15,
        'sym_orange.png': 15,
        'sym_blue.png': 15,
        'sym_cup.png': 10,
        'sym_shell.png': 8,
        'sym_ring.png': 5,
        'sym_helmet.png': 5
    };

    function sleep(milliseconds) {
        return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
    }

    function formatNumber(value) {
        return Math.floor(Number(value) || 0).toLocaleString('en-US');
    }

    function updateUI() {
        balanceValue.textContent = formatNumber(bonusActive ? bonusWinTotal : balance);
        betValue.textContent = formatNumber(currentBet);
        if (winPopup && bonusActive) {
            winPopup.style.direction = 'rtl';
            winPopup.textContent = formatNumber(bonusWinTotal);
        }
        const controlsLocked = isSpinning || bonusActive || bonusPendingStart;
        const betLocked = isSpinning || bonusActive || bonusPendingStart;
        btnMinus.disabled = betLocked || betLevels.indexOf(currentBet) <= 0;
        btnPlus.disabled = betLocked || betLevels.indexOf(currentBet) >= betLevels.length - 1;
        spinBtn.disabled = controlsLocked || !walletReady;
        spinBtn.setAttribute('aria-busy', String(isSpinning || bonusActive));
        if (bonusBtn) {
            bonusBtn.classList.toggle('is-unavailable', authoritativeMode && !bonusSupported);
            bonusBtn.setAttribute('aria-disabled', String(isSpinning || bonusActive || bonusPendingStart || !walletReady));
        }
    }

    function setBusy(busy) {
        isSpinning = Boolean(busy);
        updateUI();
    }

    function currentMotion() {
        return isFast
            ? {
                reelLoop: '0.14s', spinDuration: 620, stopGap: 78, reelStop: 180,
                explosion: 170, fall: 290, tumblePause: 285, orbDrop: 270, winNotice: 850
            }
            : {
                reelLoop: '0.235s', spinDuration: 1050, stopGap: 145, reelStop: 290,
                explosion: 310, fall: 520, tumblePause: 480, orbDrop: 500, winNotice: 1450
            };
    }

    function applySpeedMode() {
        gameScene.dataset.speed = isFast ? 'fast' : 'slow';
        speedBtn.setAttribute('aria-pressed', String(isFast));
        speedBtn.setAttribute('aria-label', `سرعة البكرات: ${isFast ? 'سريع' : 'بطيء'}`);
        if (speedLabel) speedLabel.textContent = isFast ? 'سريع' : 'بطيء';
        speedBtn.classList.toggle('is-fast', isFast);
    }

    btnMinus.addEventListener('click', () => {
        if (isSpinning || bonusActive || bonusPendingStart) return;
        const index = betLevels.indexOf(currentBet);
        if (index > 0) {
            currentBet = betLevels[index - 1];
            updateUI();
        }
    });

    btnPlus.addEventListener('click', () => {
        if (isSpinning || bonusActive || bonusPendingStart) return;
        const index = betLevels.indexOf(currentBet);
        if (index < betLevels.length - 1) {
            currentBet = betLevels[index + 1];
            updateUI();
        }
    });

    speedBtn.addEventListener('click', () => {
        isFast = !isFast;
        applySpeedMode();
    });

    function getRandomWeightedSymbol() {
        const entries = Object.entries(symbolWeights);
        const totalWeight = entries.reduce((sum, [, weight]) => sum + weight, 0);
        let random = Math.random() * totalWeight;
        for (const [symbol, weight] of entries) {
            if (random < weight) return symbol;
            random -= weight;
        }
        return 'sym_orange.png';
    }

    function generateFinalBoard(allowHestiaTrigger = true) {
        const hystiaPool = [
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3
        ];
        // Four Hestia symbols are a natural bonus trigger (demo/local mode only).
        const targetHystia = allowHestiaTrigger && Math.random() < 0.012
            ? 4
            : hystiaPool[Math.floor(Math.random() * hystiaPool.length)];
        const newBoard = Array.from({ length: rows }, () =>
            Array.from({ length: cols }, () => getRandomWeightedSymbol())
        );

        const availableCells = Array.from({ length: rows * cols }, (_, index) => index);
        for (let placed = 0; placed < targetHystia; placed += 1) {
            const pick = placed + Math.floor(Math.random() * (availableCells.length - placed));
            [availableCells[placed], availableCells[pick]] = [availableCells[pick], availableCells[placed]];
            const cellIndex = availableCells[placed];
            newBoard[Math.floor(cellIndex / cols)][cellIndex % cols] = 'sym_hystia.png';
        }
        return newBoard;
    }

    function createGridDOM() {
        grid.innerHTML = '';
        for (let index = 0; index < rows * cols; index += 1) {
            const cell = document.createElement('div');
            cell.className = 'slot-cell';
            const image = document.createElement('img');
            image.className = 'slot-symbol';
            image.src = window.HYSTIA_ASSET(getRandomWeightedSymbol());
            image.alt = '';
            image.draggable = false;
            cell.appendChild(image);
            grid.appendChild(cell);
        }
    }

    function restartAnimation(image, className) {
        image.classList.remove('falling', 'exploding', 'reel-stop');
        image.style.animation = 'none';
        void image.offsetWidth;
        image.style.animation = '';
        image.classList.add(className);
    }

    // Every moving symbol uses the same clipped cell and 150% image scale as a stopped symbol.
    function spinReelsToBoard(finalBoard) {
        const motion = currentMotion();
        const overlay = document.createElement('div');
        overlay.className = 'reel-spin-overlay';
        overlay.setAttribute('aria-hidden', 'true');

        const reelWindows = [];
        for (let column = 0; column < cols; column += 1) {
            const reelWindow = document.createElement('div');
            reelWindow.className = 'reel-column-window';
            const strip = document.createElement('div');
            strip.className = 'reel-column-strip';
            strip.style.animationDuration = motion.reelLoop;

            const stripSymbols = Array.from({ length: 10 }, () => getRandomWeightedSymbol());
            stripSymbols.concat(stripSymbols).forEach((symbol) => {
                const stripCell = document.createElement('div');
                stripCell.className = 'reel-strip-cell';
                const symbolImage = document.createElement('img');
                symbolImage.className = 'reel-strip-symbol';
                symbolImage.src = window.HYSTIA_ASSET(symbol);
                symbolImage.alt = '';
                symbolImage.draggable = false;
                stripCell.appendChild(symbolImage);
                strip.appendChild(stripCell);
            });

            reelWindow.appendChild(strip);
            overlay.appendChild(reelWindow);
            reelWindows[column] = reelWindow;
        }

        grid.querySelectorAll('.slot-symbol').forEach((image) => {
            image.classList.remove('falling', 'exploding', 'reel-stop');
            image.style.visibility = 'hidden';
        });
        grid.appendChild(overlay);

        for (let stopIndex = 0; stopIndex < cols; stopIndex += 1) {
            const column = cols - 1 - stopIndex;
            window.setTimeout(() => {
                for (let row = 0; row < rows; row += 1) {
                    const cell = grid.children[row * cols + column];
                    const image = cell ? cell.querySelector('.slot-symbol') : null;
                    if (!image) continue;
                    image.src = window.HYSTIA_ASSET(finalBoard[row][column]);
                    image.style.visibility = 'visible';
                    restartAnimation(image, 'reel-stop');
                    window.setTimeout(() => image.classList.remove('reel-stop'), motion.reelStop + 30);
                }

                const reelWindow = reelWindows[column];
                if (reelWindow) {
                    reelWindow.classList.add('is-stopping');
                    window.setTimeout(() => reelWindow.remove(), motion.reelStop);
                }
            }, motion.spinDuration + stopIndex * motion.stopGap);
        }

        const totalTime = motion.spinDuration + (cols - 1) * motion.stopGap + motion.reelStop;
        window.setTimeout(() => overlay.remove(), totalTime + 40);
        return totalTime;
    }

    function chooseWeightedMultiplier(isBonusSpin) {
        const roll = Math.random();
        if (isBonusSpin) return roll < 0.78 ? 2 : 3;
        if (roll < 0.56) return 2;
        if (roll < 0.86) return 3;
        if (roll < 0.98) return 10;
        return 20;
    }

    function createMultiplierDrops(isBonusSpin) {
        let count = 0;
        if (isBonusSpin) {
            // A single, modest multiplier appears occasionally during free spins.
            if (Math.random() < 0.22) count = 1;
        } else if (Math.random() < 0.25) {
            count = Math.random() < 0.10 ? 2 : 1;
        }

        const availableCells = Array.from({ length: rows * cols }, (_, index) => index);
        const drops = [];
        for (let index = 0; index < count; index += 1) {
            const pick = Math.floor(Math.random() * availableCells.length);
            const cellIndex = availableCells.splice(pick, 1)[0];
            drops.push({
                row: Math.floor(cellIndex / cols),
                column: cellIndex % cols,
                value: chooseWeightedMultiplier(isBonusSpin)
            });
        }
        return drops;
    }

    function addMultiplierToBoard(position, value) {
        const row = position && Number.isInteger(position.row) ? position.row : Math.floor(Math.random() * rows);
        const column = position && Number.isInteger(position.column) ? position.column : Math.floor(Math.random() * cols);
        const multiplierValue = Number(value);
        const targetCell = grid.children[row * cols + column];
        if (!targetCell || ![2, 3, 10, 20].includes(multiplierValue)) return;

        const multiplierImage = document.createElement('img');
        multiplierImage.src = window.HYSTIA_ASSET(`multi_${multiplierValue}.png`);
        multiplierImage.className = 'multiplier-orb';
        multiplierImage.alt = `×${multiplierValue}`;
        multiplierImage.draggable = false;
        targetCell.appendChild(multiplierImage);
    }

    function updateBonusProgress() {
        if (!bonusProgress) return;
        const completed = Math.min(BONUS_SPINS, bonusSpinsCompleted);
        const remaining = Math.max(0, BONUS_SPINS - completed);
        bonusProgress.textContent = `اللفات المجانية: ${completed}/${BONUS_SPINS} · المتبقي ${remaining}`;
        bonusProgress.hidden = !bonusActive;
    }

    function showBonusIntro(title, message, hint) {
        if (!bonusIntro) return;
        bonusPendingStart = true;
        bonusSummaryPending = false;
        bonusIntroTitle.textContent = title;
        bonusIntroText.textContent = message;
        bonusIntroHint.textContent = hint;
        bonusIntro.hidden = false;
        updateUI();
    }

    function openBonusPurchase() {
        if (!bonusBuyModal || isSpinning || bonusActive || bonusPendingStart) return;
        if (!walletReady) {
            if (winScreen) winScreen.textContent = 'جارٍ الاتصال بمحفظة اللعبة، حاول بعد لحظة.';
            return;
        }
        if (authoritativeMode && !bonusSupported) {
            if (winScreen) winScreen.textContent = 'ميزة شراء البونص تحتاج تفعيلها على خادم اللعبة أولاً.';
            return;
        }
        const price = currentBet * 100;
        bonusBuyPrice.textContent = formatNumber(price);
        bonusBuyStatus.textContent = balance < price ? 'رصيدك غير كافٍ لشراء البونص.' : 'سيتم خصم السعر وتفعيل 15 لفة مجانية.';
        bonusBuyConfirm.disabled = balance < price;
        bonusBuyModal.hidden = false;
    }

    function playBonusPurchaseCue() {
        try {
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            if (!AudioContextClass) return;
            const context = new AudioContextClass();
            const master = context.createGain();
            master.gain.setValueAtTime(0.0001, context.currentTime);
            master.gain.exponentialRampToValueAtTime(0.16, context.currentTime + 0.06);
            master.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 1.65);
            master.connect(context.destination);
            const notes = [523.25, 659.25, 783.99, 1046.5];
            notes.forEach((frequency, index) => {
                const oscillator = context.createOscillator();
                const gain = context.createGain();
                oscillator.type = 'triangle';
                oscillator.frequency.setValueAtTime(frequency, context.currentTime + index * 0.13);
                gain.gain.setValueAtTime(0.0001, context.currentTime + index * 0.13);
                gain.gain.exponentialRampToValueAtTime(0.65, context.currentTime + index * 0.13 + 0.035);
                gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + index * 0.13 + 0.42);
                oscillator.connect(gain);
                gain.connect(master);
                oscillator.start(context.currentTime + index * 0.13);
                oscillator.stop(context.currentTime + index * 0.13 + 0.44);
            });
            window.setTimeout(() => context.close().catch(() => {}), 1900);
        } catch (error) {
            console.warn('Hystia bonus cue unavailable:', error);
        }
    }

    async function showPurchasedBonusReveal() {
        const revealBoard = Array.from({ length: rows }, () =>
            Array.from({ length: cols }, () => getRandomWeightedSymbol())
        );
        const positions = Array.from({ length: rows * cols }, (_, index) => index);
        for (let i = positions.length - 1; i > 0; i -= 1) {
            const j = Math.floor(Math.random() * (i + 1));
            [positions[i], positions[j]] = [positions[j], positions[i]];
        }
        positions.slice(0, 4).forEach((index) => {
            revealBoard[Math.floor(index / cols)][index % cols] = 'sym_hystia.png';
        });
        playBonusPurchaseCue();
        const duration = spinReelsToBoard(revealBoard);
        await sleep(duration + 120);
        board = revealBoard.map((row) => row.slice());
        grid.querySelectorAll('.multiplier-orb').forEach((orb) => orb.remove());
        const hystiaImages = [];
        revealBoard.forEach((row, r) => row.forEach((symbol, c) => {
            if (symbol === 'sym_hystia.png') {
                const cell = grid.children[r * cols + c];
                const image = cell && cell.querySelector('.slot-symbol');
                if (image) hystiaImages.push(image);
            }
        }));
        hystiaImages.forEach((image) => image.classList.add('hestia-bonus-glow'));
        await sleep(650);
        hystiaImages.forEach((image) => image.classList.remove('hestia-bonus-glow'));
    }

    async function confirmBonusPurchase() {
        if (isSpinning || bonusActive || bonusPendingStart) return;
        const price = currentBet * 100;
        const purchaseBet = currentBet;
        if (balance < price) {
            bonusBuyStatus.textContent = 'رصيدك غير كافٍ لشراء البونص.';
            bonusBuyConfirm.disabled = true;
            return;
        }

        bonusBuyConfirm.disabled = true;
        bonusBuyCancel.disabled = true;
        bonusBuyStatus.textContent = 'جارٍ تأكيد شراء البونص...';
        try {
            let bonusId = null;
            if (authoritativeMode) {
                if (!bridge || typeof bridge.purchaseBonus !== 'function') {
                    throw new Error('شراء البونص غير مدعوم في اتصال اللوبي الحالي.');
                }
                const purchase = await bridge.purchaseBonus(price, purchaseBet);
                balance = purchase.balance;
                bonusId = purchase.bonusId;
            } else {
                balance -= price;
            }

            bonusState = { bonusId };
            bonusBaseBalance = balance;
            bonusWinTotal = 0;
            bonusSpinsCompleted = 0;
            bonusSpinsRemaining = BONUS_SPINS;
            bonusBuyModal.hidden = true;
            await showPurchasedBonusReveal();
            showBonusIntro('مبروك! ربحت 15 لفة مجانية', 'تم تفعيل البونص بنجاح.', 'انقر على أي مكان بالشاشة لبدء اللعب');
            updateUI();
        } catch (error) {
            console.error('Hystia bonus purchase failed:', error);
            bonusBuyStatus.textContent = error.message || 'تعذر شراء البونص.';
            bonusBuyConfirm.disabled = balance < price;
        } finally {
            bonusBuyCancel.disabled = false;
        }
    }

    function showBonusSummary() {
        bonusSummaryPending = true;
        bonusPendingStart = true;
        bonusIntroTitle.textContent = 'انتهت اللفات المجانية';
        bonusIntroText.textContent = 'تم تحديث رصيدك تلقائياً بعد انتهاء البونص.';
        bonusIntroHint.textContent = 'انقر للمتابعة';
        bonusIntro.hidden = false;
        updateUI();
    }

    async function startBonusRound() {
        if (!bonusPendingStart || bonusActive) return;
        if (bonusSummaryPending) {
            bonusIntro.hidden = true;
            bonusPendingStart = false;
            bonusSummaryPending = false;
            updateUI();
            return;
        }
        if (!bonusState) return;

        bonusIntro.hidden = true;
        bonusPendingStart = false;
        bonusActive = true;
        bonusSpinsCompleted = 0;
        bonusSpinsRemaining = BONUS_SPINS;
        gameScene.classList.add('is-bonus-active');
        if (winPopup) {
            winPopup.style.direction = 'rtl';
            winPopup.textContent = formatNumber(bonusWinTotal);
        }
        updateBonusProgress();
        updateUI();

        for (let index = 0; index < BONUS_SPINS; index += 1) {
            if (!bonusActive) break;
            const completed = await spin(true);
            if (!completed) break;
            bonusSpinsCompleted += 1;
            bonusSpinsRemaining = BONUS_SPINS - bonusSpinsCompleted;
            updateBonusProgress();
            if (bonusSpinsRemaining > 0) await sleep(isFast ? 180 : 360);
        }

        bonusActive = false;
        if (gameScene) gameScene.classList.remove('is-bonus-active');
        if (bonusProgress) bonusProgress.hidden = true;
        // Bonus winnings are only the real random payouts from the 15 free spins.
        // No minimum payout is added and the purchase price is never refunded automatically.
        if (winPopup) {
            winPopup.style.direction = 'rtl';
            winPopup.textContent = formatNumber(bonusWinTotal);
        }
        bonusState = null;
        showBonusSummary();
    }

    if (bonusBtn) {
        bonusBtn.addEventListener('click', openBonusPurchase);
        bonusBtn.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                openBonusPurchase();
            }
        });
    }
    if (bonusBuyConfirm) bonusBuyConfirm.addEventListener('click', confirmBonusPurchase);
    if (bonusBuyCancel) bonusBuyCancel.addEventListener('click', () => {
        if (!isSpinning && !bonusActive) bonusBuyModal.hidden = true;
    });
    if (bonusIntro) {
        bonusIntro.addEventListener('click', startBonusRound);
        bonusIntro.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                startBonusRound();
            }
        });
    }

    async function spin(isBonusSpin = false) {
        if (isSpinning || (bonusActive && !isBonusSpin) || (bonusPendingStart && !isBonusSpin)) return false;
        if (!walletReady) {
            if (winScreen) winScreen.textContent = 'جارٍ الاتصال بمحفظة اللعبة، حاول بعد لحظة.';
            return false;
        }
        if (!isBonusSpin && balance < currentBet) {
            window.alert('الرصيد غير كافٍ!');
            return false;
        }

        const balanceAtSpinStart = balance;
        let localSpinCommitted = false;
        setBusy(true);
        currentRoundWin = 0;
        tumbleDepth = 0;
        currentMultiplier = 1;
        authoritativeBalance = null;
        thisSpinIsAuthoritative = false;
        window.clearTimeout(popupTimeout);

        grid.querySelectorAll('.multiplier-orb').forEach((orb) => orb.remove());
        if (winScreen) winScreen.innerHTML = '';
        if (winPopup && !isBonusSpin) winPopup.textContent = '';

        try {
            let finalBoard;
            let multiplierDrops = [];
            let serverResult = null;
            let multiplierPosition = null;

            if (authoritativeMode && bridge) {
                if (isBonusSpin && !bonusSupported) throw new Error('اللفات المجانية غير مفعّلة على الخادم.');
                serverResult = await bridge.requestSpin(currentBet, {
                    bonusSpin: isBonusSpin,
                    bonusId: isBonusSpin && bonusState ? bonusState.bonusId : null
                });
                if (!serverResult) throw new Error('لم تصل نتيجة موثوقة من الخادم.');
                if (isBonusSpin && serverResult.bonusSpin !== true) {
                    throw new Error('الخادم لم يؤكد أن هذه لفة مجانية.');
                }
                finalBoard = serverResult.board;
                authoritativeBalance = serverResult.balance;
                currentMultiplier = serverResult.multiplier || 1;
                multiplierPosition = serverResult.multiplierPosition || null;
                thisSpinIsAuthoritative = true;
            } else {
                if (!isBonusSpin) {
                    balance -= currentBet;
                    updateUI();
                }
                finalBoard = generateFinalBoard(!isBonusSpin);
                multiplierDrops = createMultiplierDrops(isBonusSpin);
                currentMultiplier = multiplierDrops.reduce((sum, drop) => sum + drop.value, 0) || 1;
            }

            if (!Array.isArray(finalBoard) || finalBoard.length !== rows || finalBoard.some((row) =>
                !Array.isArray(row) || row.length !== cols || row.some((symbol) => !validSymbols.includes(symbol)))) {
                throw new Error('ترتيب البكرات المستلم غير صالح.');
            }

            const reelSpinTime = spinReelsToBoard(finalBoard);
            await sleep(reelSpinTime);
            board = finalBoard.map((row) => row.slice());

            if (thisSpinIsAuthoritative && currentMultiplier > 1) {
                if (serverResult.multiplierDrops && serverResult.multiplierDrops.length) {
                    serverResult.multiplierDrops.forEach((drop) => addMultiplierToBoard(drop, drop.value));
                } else {
                    addMultiplierToBoard(multiplierPosition, currentMultiplier);
                }
            } else if (!thisSpinIsAuthoritative) {
                multiplierDrops.forEach((drop) => addMultiplierToBoard(drop, drop.value));
            }

            if (thisSpinIsAuthoritative) {
                await processAuthoritativeTumbles(serverResult);
            } else {
                await processTumble();
            }
            localSpinCommitted = true;

            const hystiaCount = finalBoard.flat().filter((symbol) => symbol === 'sym_hystia.png').length;
            const serverAwardedBonus = thisSpinIsAuthoritative && serverResult.bonusSpinsAwarded === BONUS_SPINS;
            const localAwardedBonus = !thisSpinIsAuthoritative && hystiaCount >= 4;
            if (!isBonusSpin && bonusSupported && (serverAwardedBonus || localAwardedBonus)) {
                bonusState = { bonusId: serverResult && serverResult.bonusId || null };
                bonusSpinsCompleted = 0;
                bonusSpinsRemaining = BONUS_SPINS;
                showBonusIntro('مبروك! ربحت 15 لفة مجانية', 'ظهرت 4 صور هستيا وفتحت لك جولة البونص.', 'انقر على أي مكان بالشاشة لبدء اللعب');
            }

            return true;
        } catch (error) {
            console.error('Hystia spin failed:', error);
            if (thisSpinIsAuthoritative && Number.isFinite(authoritativeBalance)) {
                balance = authoritativeBalance;
                updateUI();
            } else if (!localSpinCommitted) {
                // A failed local spin is atomic: restore the pre-spin balance instead of losing a bet.
                balance = balanceAtSpinStart;
                updateUI();
            }
            if (winScreen) winScreen.textContent = error.message || 'تعذر تنفيذ الدورة.';
            return false;
        } finally {
            setBusy(false);
        }
    }

    function findClusters() {
        const counts = Object.create(null);
        const positions = Object.create(null);
        for (let row = 0; row < rows; row += 1) {
            for (let column = 0; column < cols; column += 1) {
                const symbol = board[row][column];
                if (symbol && symbol !== 'sym_hystia.png') {
                    counts[symbol] = (counts[symbol] || 0) + 1;
                    if (!positions[symbol]) positions[symbol] = [];
                    positions[symbol].push({ row, column });
                }
            }
        }
        return Object.keys(counts)
            .filter((symbol) => counts[symbol] >= 8)
            .map((symbol) => ({ symbol, positions: positions[symbol] }));
    }

    function applyGravity() {
        for (let column = 0; column < cols; column += 1) {
            let emptySpaces = 0;
            for (let row = rows - 1; row >= 0; row -= 1) {
                if (board[row][column] === null) {
                    emptySpaces += 1;
                } else if (emptySpaces > 0) {
                    board[row + emptySpaces][column] = board[row][column];
                    board[row][column] = null;
                }
            }
            for (let row = 0; row < emptySpaces; row += 1) {
                board[row][column] = getRandomWeightedSymbol();
            }
        }
    }

    function finishSpin() {
        if (thisSpinIsAuthoritative && Number.isFinite(authoritativeBalance)) {
            balance = authoritativeBalance;
        }
        // Multipliers not collected by a winning tumble expire with this spin.
        grid.querySelectorAll('.multiplier-orb').forEach((orb) => orb.remove());
        setBusy(false);
    }

    async function processAuthoritativeTumbles(serverResult) {
        const motion = currentMotion();
        for (const tumble of serverResult.tumbles) {
            if (!tumble.wins.length) continue;
            const winningPositions = new Set();
            let baseWin = 0;
            tumble.wins.forEach((win) => {
                baseWin += win.payout;
                win.positions.forEach(({ row, column }) => winningPositions.add(`${row}-${column}`));
                if (winScreen) {
                    const rowElement = document.createElement('div');
                    rowElement.className = 'win-row';
                    const text = document.createElement('span');
                    let label = `${win.count}x = ${formatNumber(win.payout)}`;
                    if (currentMultiplier > 1) label += ` × ${currentMultiplier}`;
                    text.textContent = label;
                    text.style.direction = 'ltr';
                    const image = document.createElement('img');
                    image.src = window.HYSTIA_ASSET(win.symbol);
                    image.alt = '';
                    rowElement.appendChild(text);
                    rowElement.appendChild(image);
                    winScreen.appendChild(rowElement);
                }
            });

            currentRoundWin += baseWin;
            if (winPopup && !bonusActive) {
                winPopup.style.direction = 'ltr';
                winPopup.textContent = currentMultiplier > 1
                    ? `${formatNumber(currentRoundWin)} × ${currentMultiplier}`
                    : formatNumber(currentRoundWin);
            }
            if (currentMultiplier > 1) grid.querySelectorAll('.multiplier-orb').forEach((orb) => orb.remove());

            winningPositions.forEach((position) => {
                const [row, column] = position.split('-').map(Number);
                const cell = grid.children[row * cols + column];
                const image = cell ? cell.querySelector('.slot-symbol') : null;
                if (image) restartAnimation(image, 'exploding');
            });

            await sleep(motion.explosion);
            const nextBoard = tumble.nextBoard;
            for (let row = 0; row < rows; row += 1) {
                for (let column = 0; column < cols; column += 1) {
                    const cell = grid.children[row * cols + column];
                    const image = cell ? cell.querySelector('.slot-symbol') : null;
                    if (!image) continue;
                    const nextSymbol = nextBoard[row][column];
                    const nextSource = window.HYSTIA_ASSET(nextSymbol);
                    if (image.getAttribute('src') !== nextSource || image.classList.contains('exploding')) {
                        image.src = nextSource;
                        image.style.visibility = 'visible';
                        restartAnimation(image, 'falling');
                    }
                    image.style.opacity = '1';
                }
            }
            board = nextBoard.map((row) => row.slice());
            await sleep(motion.fall + motion.tumblePause);
        }

        if (winPopup && !bonusActive && serverResult.totalWin > 0) winPopup.textContent = formatNumber(serverResult.totalWin);
        balance = serverResult.balance;
        if (bonusActive && Number.isFinite(Number(serverResult.totalWin))) {
            bonusWinTotal += Math.max(0, Number(serverResult.totalWin));
        }
        updateUI();
        setBusy(false);
    }

    async function processTumble() {
        const motion = currentMotion();
        if (tumbleDepth >= 12) {
            console.warn('Hystia: tumble safety limit reached for this spin.');
            finishSpin();
            return;
        }
        tumbleDepth += 1;
        const clusters = findClusters();
        if (clusters.length === 0) {
            finishSpin();
            return;
        }

        let roundWinForThisTumble = 0;
        clusters.forEach((cluster) => {
            const count = cluster.positions.length;
            const table = paytable[cluster.symbol];
            let clusterWin = 0;
            if (table) {
                const matchingCounts = Object.keys(table).map(Number).filter((minimum) => count >= minimum);
                const bestMatch = matchingCounts.length ? Math.max(...matchingCounts) : 0;
                if (bestMatch > 0) clusterWin = table[bestMatch] * (currentBet / 300);
            }
            if (clusterWin > 0) {
                roundWinForThisTumble += clusterWin;
                if (winScreen) {
                    const row = document.createElement('div');
                    row.className = 'win-row';
                    const text = document.createElement('span');
                    let winText = `${count}x = ${formatNumber(clusterWin)}`;
                    if (currentMultiplier > 1) winText += ` × ${currentMultiplier}`;
                    text.textContent = winText;
                    text.style.direction = 'ltr';
                    const image = document.createElement('img');
                    image.src = window.HYSTIA_ASSET(cluster.symbol);
                    image.alt = '';
                    row.appendChild(text);
                    row.appendChild(image);
                    winScreen.appendChild(row);
                }
            }
        });

        if (roundWinForThisTumble > 0) {
            currentRoundWin += roundWinForThisTumble;
            if (!thisSpinIsAuthoritative) {
                const payout = roundWinForThisTumble * currentMultiplier;
                if (bonusActive) {
                    bonusWinTotal += payout;
                } else {
                    balance += payout;
                }
                updateUI();
            }
            if (winPopup && !bonusActive) {
                window.clearTimeout(popupTimeout);
                winPopup.style.direction = 'ltr';
                winPopup.textContent = currentMultiplier > 1
                    ? `${formatNumber(currentRoundWin)} × ${currentMultiplier}`
                    : formatNumber(currentRoundWin);
                if (currentMultiplier > 1) {
                    const winToShow = currentRoundWin * currentMultiplier;
                    popupTimeout = window.setTimeout(() => {
                        winPopup.textContent = formatNumber(winToShow);
                    }, motion.winNotice);
                }
            }
            if (currentMultiplier > 1) grid.querySelectorAll('.multiplier-orb').forEach((orb) => orb.remove());
        }

        const allWinningPositions = new Set();
        clusters.forEach((cluster) => cluster.positions.forEach(({ row, column }) => allWinningPositions.add(`${row}-${column}`)));
        allWinningPositions.forEach((position) => {
            const [row, column] = position.split('-').map(Number);
            const cell = grid.children[row * cols + column];
            const image = cell ? cell.querySelector('.slot-symbol') : null;
            if (image) {
                image.classList.remove('falling', 'reel-stop');
                restartAnimation(image, 'exploding');
            }
            board[row][column] = null;
        });

        await sleep(motion.explosion);
        applyGravity();
        for (let row = 0; row < rows; row += 1) {
            for (let column = 0; column < cols; column += 1) {
                const cellIndex = row * cols + column;
                const cell = grid.children[cellIndex];
                const image = cell ? cell.querySelector('.slot-symbol') : null;
                if (!image) continue;
                const expectedSource = window.HYSTIA_ASSET(board[row][column]);
                if (image.getAttribute('src') !== expectedSource || image.classList.contains('exploding')) {
                    image.src = expectedSource;
                    image.style.visibility = 'visible';
                    restartAnimation(image, 'falling');
                }
                image.style.opacity = '1';
            }
        }
        await sleep(motion.fall + motion.tumblePause);
        await processTumble();
    }

    spinBtn.addEventListener('click', () => spin(false));

    if (bonusBuyModal) bonusBuyModal.hidden = true;
    if (bonusIntro) bonusIntro.hidden = true;
    if (bonusProgress) bonusProgress.hidden = true;

    createGridDOM();
    const initialBoard = generateFinalBoard(false);
    let initialCellIndex = 0;
    for (let row = 0; row < rows; row += 1) {
        for (let column = 0; column < cols; column += 1) {
            const cell = grid.children[initialCellIndex];
            if (cell) {
                const image = cell.querySelector('.slot-symbol');
                image.src = window.HYSTIA_ASSET(initialBoard[row][column]);
                image.classList.add('falling');
            }
            initialCellIndex += 1;
        }
    }
    board = initialBoard;
    applySpeedMode();
    updateUI();

    window.addEventListener('hystia:balance', (event) => {
        if (!event.detail || !Number.isFinite(Number(event.detail.balance))) return;
        balance = Math.max(0, Number(event.detail.balance));
        updateUI();
    });

    if (bridge) {
        bridge.initialize().then((session) => {
            authoritativeMode = Boolean(session && session.authoritative);
            bonusSupported = !authoritativeMode || Boolean(session && session.bonusSupported);
            walletReady = true;
            if (session && Number.isFinite(Number(session.balance))) {
                balance = Math.max(0, Number(session.balance));
                updateUI();
            }
        }).catch((error) => {
            authoritativeMode = bridge.isAuthoritative();
            bonusSupported = false;
            console.error('Hystia wallet connection failed:', error);
            if (winScreen) winScreen.textContent = 'تعذر الاتصال بمحفظة اللعبة.';
            updateUI();
        });
    }
})();

/* ===== MODULE 3: loading, START, gate and music ===== */
(() => {
    'use strict';

    const gameScene = document.getElementById('game-scene');
    const loadingScreen = document.getElementById('loading-screen');
    const loadingFill = document.getElementById('loading-fill');
    const loadingNumber = document.getElementById('loading-number');
    const loadingStatus = document.getElementById('loading-status');
    const startButton = document.getElementById('start-button');
    const doorLayer = document.getElementById('door-transition');
    const music = document.getElementById('hystia-music');
    const gameMusicButton = document.getElementById('music-toggle-game');

    if (!gameScene || !loadingScreen || !loadingFill || !loadingNumber || !startButton || !doorLayer || !music) {
        console.error('Hystia intro: a required intro element is missing.');
        return;
    }

    const imageAssets = [
        'loading-hystia.png', 'main.png', 'spin.png',
        'portal-left.png', 'portal-right.png',
        'sym_hystia.png', 'sym_red.png', 'sym_cup.png',
        'sym_shell.png', 'sym_ring.png', 'sym_orange.png',
        'sym_blue.png', 'sym_green.png', 'sym_purple.png',
        'sym_helmet.png', 'multi_2.png', 'multi_3.png',
        'multi_10.png', 'multi_20.png'
    ];

    let musicStarted = false;
    let startSequenceRunning = false;
    let musicFadeToken = 0;

    function updateMusicButton() {
        if (!gameMusicButton) return;
        const playing = !music.paused;
        gameMusicButton.classList.toggle('is-playing', playing);
        gameMusicButton.textContent = playing ? '♫' : '♪';
        gameMusicButton.setAttribute('aria-label', playing ? 'إيقاف الموسيقى الصينية' : 'تشغيل الموسيقى الصينية');
        gameMusicButton.title = playing ? 'إيقاف الموسيقى' : 'تشغيل الموسيقى الصينية';
    }

    function setProgress(value) {
        const percent = Math.max(0, Math.min(100, Math.round(value)));
        loadingFill.style.transform = `scaleX(${percent / 100})`;
        loadingFill.setAttribute('aria-valuenow', String(percent));
        loadingNumber.textContent = `${percent}%`;
        loadingNumber.setAttribute('aria-label', `اكتمل التحميل ${percent} بالمئة`);
    }

    function wait(milliseconds) {
        return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
    }

    function preloadImages() {
        return Promise.all(imageAssets.map((source) => new Promise((resolve) => {
            const image = new Image();
            image.onload = resolve;
            image.onerror = () => {
                console.warn('Hystia: image could not be preloaded:', source);
                resolve();
            };
            image.src = window.HYSTIA_ASSET(source);
        })));
    }

    async function runLoadingSequence() {
        const startedAt = performance.now();
        const minimumDuration = 1900;
        let assetsReady = false;
        const preloadPromise = preloadImages().then(() => { assetsReady = true; });

        await new Promise((resolve) => {
            const tick = (now) => {
                const elapsed = now - startedAt;
                const timeProgress = Math.min(90, (elapsed / minimumDuration) * 90);
                setProgress(timeProgress);
                if (elapsed >= minimumDuration && assetsReady) {
                    setProgress(100);
                    window.setTimeout(resolve, 320);
                    return;
                }
                window.requestAnimationFrame(tick);
            };
            window.requestAnimationFrame(tick);
        });
        await preloadPromise;

        loadingStatus.textContent = 'اكتمل التحميل، اضغط للبدء';
        loadingNumber.textContent = '100%';
        startButton.hidden = false;
        startButton.disabled = false;
        startButton.classList.add('is-ready');
        startButton.focus({ preventScroll: true });
    }

    function startMusicFromGesture() {
        // Call play directly in the START click handler to satisfy mobile autoplay policies.
        music.volume = 0;
        const playAttempt = music.play();
        if (playAttempt && typeof playAttempt.then === 'function') {
            playAttempt.then(() => {
                musicStarted = true;
                updateMusicButton();
                if (gameScene.classList.contains('is-visible')) fadeMusicIn();
            }).catch((error) => {
                musicStarted = false;
                console.warn('Hystia music could not start:', error);
                updateMusicButton();
            });
        }
    }

    function fadeMusicIn() {
        if (music.paused) return;
        const token = ++musicFadeToken;
        const startVolume = Math.max(0, Math.min(1, Number(music.volume) || 0));
        const targetVolume = 0.38;
        const startedAt = performance.now();
        const duration = 950;

        const step = (now) => {
            if (music.paused || token !== musicFadeToken) return;
            const progress = Math.min(1, (now - startedAt) / duration);
            const nextVolume = startVolume + (targetVolume - startVolume) * progress;
            music.volume = Math.max(0, Math.min(1, nextVolume));
            if (progress < 1) window.requestAnimationFrame(step);
        };
        window.requestAnimationFrame(step);
    }

    async function openGateAndShowGame() {
        loadingScreen.classList.add('is-hidden');
        await wait(380);
        loadingScreen.hidden = true;

        doorLayer.hidden = false;
        doorLayer.setAttribute('aria-hidden', 'false');
        doorLayer.classList.add('is-active');
        await wait(120);
        doorLayer.classList.add('is-opening');

        // The game remains hidden until both leaves and the transition layer have disappeared.
        await wait(1900);
        doorLayer.classList.add('is-fading');
        await wait(410);

        doorLayer.classList.remove('is-active', 'is-opening', 'is-fading');
        doorLayer.hidden = true;
        doorLayer.setAttribute('aria-hidden', 'true');

        gameScene.classList.add('is-visible');
        gameScene.setAttribute('aria-hidden', 'false');
        await wait(320);

        if (gameMusicButton) {
            gameMusicButton.hidden = false;
            gameMusicButton.classList.add('is-visible');
        }
        if (musicStarted) fadeMusicIn();
        updateMusicButton();
    }

    startButton.addEventListener('click', async () => {
        if (startSequenceRunning || startButton.disabled) return;
        startSequenceRunning = true;
        startButton.disabled = true;
        startButton.classList.remove('is-ready');
        startButton.querySelector('.start-button-main').textContent = 'OPENING...';
        loadingStatus.textContent = 'تُفتح بوابة هستيا...';

        startMusicFromGesture();
        try {
            await openGateAndShowGame();
        } catch (error) {
            console.error('Hystia gate sequence failed:', error);
            doorLayer.hidden = true;
            loadingScreen.hidden = true;
            gameScene.classList.add('is-visible');
            gameScene.setAttribute('aria-hidden', 'false');
            if (musicStarted) fadeMusicIn();
        }
    });

    if (gameMusicButton) {
        gameMusicButton.addEventListener('click', async () => {
            try {
                if (music.paused) {
                    music.volume = 0.38;
                    await music.play();
                    musicStarted = true;
                } else {
                    music.pause();
                }
            } catch (error) {
                console.warn('Hystia music toggle failed:', error);
            }
            updateMusicButton();
        });
    }

    music.addEventListener('play', updateMusicButton);
    music.addEventListener('pause', updateMusicButton);
    updateMusicButton();

    runLoadingSequence().catch((error) => {
        console.error('Hystia loading sequence failed:', error);
        setProgress(100);
        loadingStatus.textContent = 'اكتمل التحميل، اضغط للبدء';
        startButton.hidden = false;
        startButton.disabled = false;
        startButton.classList.add('is-ready');
    });
})();
