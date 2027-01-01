// T.java - texts of the app, English and German (language of the phone).
package net.bytera.rmmagent;

import java.util.Locale;

final class T {
    static String t(String en, String de) { return Locale.getDefault().getLanguage().equals("de") ? de : en; }
}
