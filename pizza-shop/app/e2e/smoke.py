"""Browser smoke test of the shop page, with fake agents (offline, free).

    npm run test:e2e        (runs: playw run e2e/smoke.py)

Starts the shop with AGENTS=fake on port 4312, orders a pizza by chat, sends a rush of walk-ins, follows the order
to DELIVERED and saves screenshots to e2e/out/. Fails on any page error.
"""

import asyncio
import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from playwright.async_api import async_playwright, expect

APP = Path(__file__).resolve().parent.parent
OUT = APP / "e2e" / "out"
PORT = 4312
URL = f"http://localhost:{PORT}"


def start_shop() -> subprocess.Popen:
    board = OUT / "board.json"
    board.unlink(missing_ok=True)
    env = {**os.environ, "AGENTS": "fake", "PORT": str(PORT), "BOARD_FILE": str(board), "DRIVE_MS_PER_MIN": "100"}
    log = open(OUT / "server.log", "w", encoding="utf-8")
    proc = subprocess.Popen("npx tsx src/index.ts", cwd=APP, env=env, stdout=log, stderr=subprocess.STDOUT, shell=True)
    for _ in range(60):
        try:
            urllib.request.urlopen(f"{URL}/api/state", timeout=1)
            return proc
        except OSError:
            time.sleep(0.5)
    stop_shop(proc)
    sys.exit("the shop did not start: see e2e/out/server.log")


def stop_shop(proc: subprocess.Popen):
    if os.name == "nt":
        subprocess.run(f"taskkill /F /T /PID {proc.pid}", shell=True, capture_output=True)
    else:
        proc.terminate()


def state() -> dict:
    return json.load(urllib.request.urlopen(f"{URL}/api/state", timeout=2))


async def main():
    OUT.mkdir(parents=True, exist_ok=True)
    proc = start_shop()
    errors: list[str] = []
    try:
        async with async_playwright() as p:
            browser = await p.chromium.launch()
            page = await browser.new_page(viewport={"width": 1500, "height": 950})
            page.on("pageerror", lambda e: errors.append(f"page error: {e}"))
            page.on("console", lambda m: m.type == "error" and errors.append(f"console: {m.text}"))
            shot = lambda name: page.screenshot(path=str(OUT / f"{name}.png"))

            await page.goto(URL)
            await expect(page.locator("#mode")).to_have_text("fake agents", timeout=10_000)
            await expect(page.locator("#chat")).to_contain_text("Hi!", timeout=10_000)
            await page.wait_for_function("() => /open/i.test(document.querySelector('#stage').textContent)", timeout=20_000)
            await shot("01-open")

            await page.fill("#msg", "large pepperoni and olives, thin crust, to 5 Main St")
            await page.press("#msg", "Enter")
            await expect(page.locator("#chat")).to_contain_text("📝", timeout=10_000)
            await expect(page.locator("#total")).to_contain_text("$18.00")
            await expect(page.locator("#total")).to_contain_text("needs your name")
            await expect(page.locator("#place")).to_be_disabled()
            await page.click("#name")
            await page.keyboard.type("Sam Lee")
            await expect(page.locator("#place")).to_be_enabled()   # at once, while still typing
            await page.press("#name", "Tab")                       # leaving the box tells the Order Desk
            await expect(page.locator("#chat")).to_contain_text("you changed: name → Sam Lee")
            await page.fill("#msg", "place it")
            await page.press("#msg", "Enter")
            await expect(page.locator("#track")).to_be_visible(timeout=10_000)
            await expect(page.locator("#chat")).to_contain_text("📌 Order #17 placed")
            await expect(page.locator("#chat")).to_contain_text("for Sam Lee")
            await expect(page.locator("#t-what")).to_contain_text("for Sam Lee")
            await shot("02-placed")

            await page.click("#rush")
            await page.wait_for_timeout(5_000)
            await shot("03-rush")
            await page.click("button.tab[data-tab=workers]")
            await expect(page.locator("#workers")).to_contain_text("Kitchen 2")
            await shot("04-workers")
            await page.click("button.tab[data-tab=console]")
            await shot("05-console")

            await expect(page.locator("#t-again")).to_be_visible(timeout=60_000)
            await expect(page.locator("#chat")).to_contain_text("On my way, Sam!")
            await shot("06-delivered")

            # wait for the rush to finish, so the board shows everything delivered
            end = time.time() + 90
            while time.time() < end and not all(t["status"] == "DELIVERED" for t in state()["tickets"]):
                await asyncio.sleep(1)
            tickets = state()["tickets"]
            print("\n".join(f"#{t['id']} {t['source']:8} {t['name']:8} {' > '.join(t['history'])}" for t in tickets))
            assert all(t["name"] for t in tickets), "every ticket has a name"
            if len(tickets) != 5 or any(t["status"] != "DELIVERED" for t in tickets):
                errors.append("not every ticket was delivered")
            await page.wait_for_timeout(2_000)
            await shot("07-all-delivered")

            solo = await browser.new_page(viewport={"width": 420, "height": 860})
            solo.on("pageerror", lambda e: errors.append(f"solo page error: {e}"))
            await solo.goto(f"{URL}/?solo")
            await expect(solo.locator("#chat")).to_contain_text("Hi!", timeout=10_000)
            await solo.screenshot(path=str(OUT / "08-solo.png"))
            await browser.close()
    finally:
        stop_shop(proc)

    print(f"screenshots in {OUT}")
    if errors:
        sys.exit("FAILED\n  " + "\n  ".join(errors))
    print("e2e smoke passed")


asyncio.run(main())
