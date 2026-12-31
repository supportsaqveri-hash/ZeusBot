
const tg = window.Telegram.WebApp;

tg.ready();
tg.expand();

// بيانات حساب Telegram
const user = tg.initDataUnsafe?.user;

if (user) {
    const name = [user.first_name, user.last_name]
        .filter(Boolean)
        .join(" ");

    document.getElementById("username").textContent =
        name || user.username || "لاعب";

    document.getElementById("userId").textContent =
        "ID: " + user.id;
}

// فتح اللعبة داخل Telegram Web App
function openGame(gameName) {
    const allowedGames = [
        "golden_tree",
        "power_of_hestia"
    ];

    if (!allowedGames.includes(gameName)) {
        return;
    }

    window.location.href =
        "/static/games/" + gameName + "/index.html";
}
