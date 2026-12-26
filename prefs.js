import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class PillyPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'preferences-system-symbolic',
        });
        window.add(page);

        const group = new Adw.PreferencesGroup({
            title: 'Collapsed Pill',
            description: 'Configure what is displayed when the pill is collapsed.',
        });
        page.add(group);

        const showDateRow = new Adw.SwitchRow({
            title: 'Show date in collapsed pill',
            subtitle: 'Display the short date alongside the time in the collapsed pill',
        });
        group.add(showDateRow);

        settings.bind(
            'show-date-in-pill',
            showDateRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
    }
}
