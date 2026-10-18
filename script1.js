/**
 * firebase-messaging-sw.js
 * MUST be served from the ROOT of the domain that will own the push subscription
 * (your backend's domain, e.g. https://your-backend.onrender.com/firebase-messaging-sw.js)
 * because Blogger (blogspot.com) does not allow hosting raw static files at its root.
 * See README.md for why this matters and how the subscribe flow is designed around it.
 */

importScripts('https://www.gstatic.com/firebasejs/10.12.4/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.12.4/firebase-messaging-compat.js');

// TODO: paste your Firebase Web App config here (safe to expose publicly).
firebase.initializeApp({
  const firebaseConfig = {
  apiKey: "AIzaSyALBqtsh2W1LziTqLzEZkcgh9rV9qg5lnw",
  authDomain: "newearningapp-fb3f0.firebaseapp.com",
  projectId: "newearningapp-fb3f0",
  storageBucket: "newearningapp-fb3f0.firebasestorage.app",
  messagingSenderId: "357386930451",
  appId: "1:357386930451:web:9dee4e67d10bf37e00f2e6"
};
const messaging = firebase.messaging();

// Handles push events that arrive while no tab is open / app is backgrounded.
messaging.onBackgroundMessage((payload) => {
  const notification = payload.notification || {};
  const title = notification.title || 'New post';
  const body = notification.body || '';
  const icon = notification.image || '/favicon.ico';
  const clickUrl = (payload.fcmOptions && payload.fcmOptions.link) || '/';

  self.registration.showNotification(title, {
    body,
    icon,
    badge: icon,
    data: { url: clickUrl },
  });
});

// Redirect to the blog post when the notification is clicked.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url === url && 'focus' in client) {
          return client.focus();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(url);
      }
    })
  );
});
