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
  const token = process.env.TMDB_API_READ_ACCESS_TOKEN;
  if (!token) throw new Error("TMDB_API_READ_ACCESS_TOKEN is not configured.");

  const response = await fetch("https://api.themoviedb.org/3/trending/movie/day?language=en-US", {
    headers: { Authorization: `Bearer ${token}`, accept: "application/json" }
  });
  if (!response.ok) {
    throw new Error(`TMDB trending request failed: ${response.status} ${await response.text()}`);
  }
  const payload = await response.json();
  const trending = (payload.results || []).filter(movie => movie && movie.id && movie.title);

  const day = new Date().toISOString().slice(0, 10);
  const dailyRef = db.collection("push_notification_daily").doc(`movies-${day}`);
  const dailySnapshot = await dailyRef.get();
  const dailyData = dailySnapshot.exists ? dailySnapshot.data() : {};
  const alreadySent = new Set(dailyData.movieKeys || []);
  const remaining = Math.max(0, 2 - Number(dailyData.count || 0));
  const selected = trending
    .filter(movie => !alreadySent.has(String(movie.id)))
    .slice(0, remaining);

  if (!selected.length) {
    console.log("No unsent trending movies available or daily limit reached.");
    return;
  }

  const tokens = await getTokens();
  if (!tokens.length) {
    console.log("No subscribers yet; movie notifications were not marked as sent.");
    return;
  }

  for (const movie of selected) {
    const movieKey = String(movie.id);
    const movieUrl = `https://www.themoviedb.org/movie/${movie.id}`;
    const overview = (movie.overview || "A popular movie is trending today.").trim();
    const shortOverview = overview.length > 110 ? `${overview.slice(0, 107)}…` : overview;

    await sendToSubscribers(
      tokens,
      `🔥 Trending Movie: ${movie.title}`,
      shortOverview,
      "https://deeprowss.com/"
    );
    await dailyRef.set({
      count: FieldValue.increment(1),
      movieKeys: FieldValue.arrayUnion(movieKey),
      updatedAt: FieldValue.serverTimestamp(),
      lastMovieUrl: movieUrl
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
