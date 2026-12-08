import type { ColorValue } from 'react-native';
import { Tabs } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { C } from '@/lib/theme';
import { useTabBarCollapsed } from '@/lib/tabbar';

type IconName = React.ComponentProps<typeof Ionicons>['name'];
const icon = (on: IconName, off: IconName) =>
  function TabIcon({ color, focused }: { color: ColorValue; focused: boolean }) {
    return <Ionicons name={focused ? on : off} size={23} color={typeof color === 'string' ? color : C.text3} />;
  };

export default function TabLayout() {
  // Platz für die Navigationsleiste des Handys (Gesten-Leiste oder |||  ○  <) – Android zeichnet randlos
  const { bottom } = useSafeAreaInsets();
  const collapsed = useTabBarCollapsed();
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: C.text,
        tabBarInactiveTintColor: C.text3,
        tabBarStyle: { backgroundColor: C.bg2, borderTopColor: C.line, height: 62 + bottom, paddingTop: 8, paddingBottom: Math.max(bottom, 8) },
        tabBarLabelStyle: { fontSize: 11, fontWeight: '600' },
        tabBarAllowFontScaling: false, // große Systemschrift schnitt „Lesezeichen“ ab
        sceneStyle: { backgroundColor: C.bg }
      }}
    >
      <Tabs.Screen name="index" options={{ title: 'Start', tabBarIcon: icon('home', 'home-outline') }} />
      {/* Im Browser mit offener Website eingeklappt (lib/tabbar.ts) */}
      <Tabs.Screen name="browser" options={{ title: 'Browser', tabBarIcon: icon('globe', 'globe-outline'), ...(collapsed ? { tabBarStyle: { display: 'none' } } : {}) }} />
      <Tabs.Screen name="bookmarks" options={{ title: 'Lesezeichen', tabBarIcon: icon('bookmark', 'bookmark-outline') }} />
      <Tabs.Screen name="devices" options={{ title: 'PC-Tabs', tabBarIcon: icon('desktop', 'desktop-outline') }} />
      <Tabs.Screen name="account" options={{ title: 'Konto', tabBarIcon: icon('person-circle', 'person-circle-outline') }} />
    </Tabs>
  );
}
