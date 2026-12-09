package app.auracar;

import android.app.Notification;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;

import org.json.JSONObject;

/**
 * Acesso às notificações do sistema.
 * Além das sessões de mídia, detecta a navegação do Google Maps para
 * iniciar/encerrar a viagem automaticamente.
 */
public class MediaListenerService extends NotificationListenerService {
    private static final String MAPS = "com.google.android.apps.maps";
    private boolean navActive = false;
    private String lastDest = "";
    private long lastUpdate = 0;
    private final Handler h = new Handler(Looper.getMainLooper());
    private Runnable pendingEnd = null;

    @Override
    public void onListenerConnected() {
        super.onListenerConnected();
        try {
            StatusBarNotification[] list = getActiveNotifications();
            if (list != null) for (StatusBarNotification sbn : list) onNotificationPosted(sbn);
        } catch (Exception ignored) {}
    }

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        if (sbn == null || !MAPS.equals(sbn.getPackageName())) return;
        Notification n = sbn.getNotification();
        if (n == null) return;
        Bundle e = n.extras;
        if (e == null) return;
        String title = text(e.getCharSequence(Notification.EXTRA_TITLE));
        String body = text(e.getCharSequence(Notification.EXTRA_TEXT));
        String sub = text(e.getCharSequence(Notification.EXTRA_SUB_TEXT));
        String big = text(e.getCharSequence(Notification.EXTRA_BIG_TEXT));
        String all = (title + " " + body + " " + sub + " " + big).toLowerCase();

        boolean nav = Notification.CATEGORY_NAVIGATION.equals(n.category)
                || hasAction(n, "encerrar", "sair", "finalizar", "parar", "exit", "end")
                || (title.matches("(?i).*\\d+\\s*(min|h).*")
                    && (body.toLowerCase().contains("km") || sub.toLowerCase().startsWith("para")));
        if (!nav) return;

        boolean arrived = all.matches(".*(voc[eê] chegou|chegou ao destino|destino alcan[cç]ado|you have arrived|arrived at).*");
        String dest = destFrom(sub, big, body);

        cancelEnd();
        if (!navActive && !arrived) {
            navActive = true;
            lastDest = dest;
            lastUpdate = System.currentTimeMillis();
            send("start", dest, title, body);
        } else if (navActive) {
            if (arrived) {
                navActive = false;
                send("end", lastDest, title, body);
                return;
            }
            long now = System.currentTimeMillis();
            if ((!dest.isEmpty() && !dest.equals(lastDest)) || now - lastUpdate > 60000) {
                lastDest = dest;
                lastUpdate = now;
                send("update", dest, title, body);
            }
        }
    }

    @Override
    public void onNotificationRemoved(StatusBarNotification sbn) {
        if (sbn != null && MAPS.equals(sbn.getPackageName()) && navActive) {
            /* o Maps pode trocar a notificação de ID; confirma antes de encerrar */
            if (pendingEnd == null) {
                pendingEnd = () -> {
                    pendingEnd = null;
                    if (navActive && !hasNavNotification()) {
                        navActive = false;
                        send("end", lastDest, "", "");
                    }
                };
                h.postDelayed(pendingEnd, 3500);
            }
        }
    }

    private void cancelEnd() {
        if (pendingEnd != null) {
            h.removeCallbacks(pendingEnd);
            pendingEnd = null;
        }
    }

    private boolean hasNavNotification() {
        try {
            StatusBarNotification[] list = getActiveNotifications();
            if (list == null) return false;
            for (StatusBarNotification s : list) {
                if (s == null || !MAPS.equals(s.getPackageName())) continue;
                Notification n = s.getNotification();
                if (n == null) continue;
                if (Notification.CATEGORY_NAVIGATION.equals(n.category)) return true;
                if (hasAction(n, "encerrar", "sair", "finalizar", "parar", "exit", "end")) return true;
            }
        } catch (Exception ignored) {}
        return false;
    }

    private boolean hasAction(Notification n, String... words) {
        if (n.actions == null) return false;
        for (Notification.Action a : n.actions) {
            if (a == null || a.title == null) continue;
            String t = a.title.toString().toLowerCase();
            for (String w : words) if (t.contains(w)) return true;
        }
        return false;
    }

    private String destFrom(String sub, String big, String body) {
        String s = sub;
        if (s == null || s.trim().isEmpty()) s = big;
        if (s == null) return "";
        s = s.replaceAll("(?i)^para\\s+", "").trim();
        if (s.isEmpty()) return "";
        if (s.matches("(?i).*\\d+\\s*(min|km).*")) return "";
        if (s.matches("(?i).*(chegando|chegada|arriv|destino).*")) return "";
        if (s.length() > 90) s = s.substring(0, 90);
        return s;
    }

    private String text(CharSequence cs) {
        return cs == null ? "" : cs.toString().trim();
    }

    private void send(String state, String dest, String title, String text) {
        try {
            JSONObject o = new JSONObject();
            o.put("state", state);
            o.put("dest", dest == null ? "" : dest);
            o.put("title", title == null ? "" : title);
            o.put("text", text == null ? "" : text);
            o.put("at", System.currentTimeMillis());
            MainActivity.emitMaps(o.toString());
        } catch (Exception ignored) {}
    }
}
