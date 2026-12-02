import { execFileSync } from "node:child_process";
import { initializeApp, cert } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
initializeApp({ credential: cert(serviceAccount) });

const db = getFirestore();
const args = process.argv.slice(2);
const movieMode = args[0] === "--movies";
const title = args[0] || "New content on Deeprowss";
const body = args[1] || "Check out the latest update!";
const url = args[2] || "https://deeprowss.com/";

async function getTokens() {
  const snapshot = await db.collection("push_tokens").get();
  return snapshot.docs
    .map(doc => ({ ref: doc.ref, token: doc.data().token }))
    .filter(item => typeof item.token === "string" && item.token.length > 0);
}

async function sendToSubscribers(tokens, notificationTitle, notificationBody, link) {
  if (!tokens.length) {
    console.log("No subscribers yet.");
    return;
  }

  const response = await getMessaging().sendEachForMulticast({
    tokens: tokens.map(item => item.token),
    notification: { title: notificationTitle, body: notificationBody },
    data: { url: link },
    webpush: { fcmOptions: { link } }
  });

  console.log(`Sent "${notificationTitle}": ${response.successCount} success, ${response.failureCount} failures.`);

  const deletions = [];
  response.responses.forEach((result, index) => {
    if (!result.success && result.error?.code?.includes("registration-token-not-registered")) {
      deletions.push(tokens[index].ref.delete());
    }
  });
  if (deletions.length) await Promise.all(deletions);
}

async function sendTrendingMovies() {
  const current = JSON.parse(
    execFileSync("git", ["show", "HEAD:content/movies/movies.json"], { encoding: "utf8" })
  );
  let previous = [];
  try {
    previous = JSON.parse(
      execFileSync("git", ["show", "HEAD^:content/movies/movies.json"], { encoding: "utf8" })
    );
  } catch {
    console.log("Previous movie list unavailable; skipping initial bulk notification.");
    return;
  }

  const previousKeys = new Set(previous.map(movie => movie.url || movie.name));
  const additions = current.filter(movie =>
    movie && movie.name && (movie.url || movie.name) && !previousKeys.has(movie.url || movie.name)
  );

  if (!additions.length) {
    console.log("No newly added movies to notify.");
    return;
  }

  const day = new Date().toISOString().slice(0, 10);
  const dailyRef = db.collection("push_notification_daily").doc(`movies-${day}`);
  const dailySnapshot = await dailyRef.get();
  const dailyData = dailySnapshot.exists ? dailySnapshot.data() : {};
  const alreadySent = new Set(dailyData.movieKeys || []);
  const remaining = Math.max(0, 2 - Number(dailyData.count || 0));
  const selected = additions
    .filter(movie => !alreadySent.has(movie.url || movie.name))
    .slice(0, remaining);

  if (!selected.length) {
    console.log("Daily movie notification limit reached or all new titles were already sent.");
    return;
  }

  const tokens = await getTokens();
  if (!tokens.length) {
    console.log("No subscribers yet; movie notifications were not marked as sent.");
    return;
  }

  for (const movie of selected) {
    const movieKey = movie.url || movie.name;
    const link = "https://deeprowss.com/";
    await sendToSubscribers(
      tokens,
      `🔥 Trending on Deeprowss: ${movie.name}`,
      "A trending movie has just been added. Tap to watch now.",
      link
    );
    await dailyRef.set({
      count: FieldValue.increment(1),
      movieKeys: FieldValue.arrayUnion(movieKey),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  }
}

async function main() {
  if (movieMode) {
    await sendTrendingMovies();
    return;
  }

  const tokens = await getTokens();
  await sendToSubscribers(tokens, title, body, url);
}

main().catch(error => {
  console.error("Failed to send notifications:", error);
  process.exit(1);
});
