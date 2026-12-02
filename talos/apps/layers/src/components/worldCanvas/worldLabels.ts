import type { Lang } from '@/locale';

type Labels = [mode: string, region: string, terrain: string, diorama: string, retry: string, normalize: string];

export const worldLabels: Record<Lang, Labels> = {
    'en-US': ['Preview mode', 'Region', 'Terrain', 'Diorama', 'Retry', 'Normalize'],
    'zh-CN': ['预览模式', '分区预览', '全局预览', '白模预览', '重试', '海拔归一'],
    'zh-HK': ['預覽模式', '分區預覽', '全局預覽', '白模預覽', '重試', '海拔歸一'],
    'ja-JP': ['プレビューモード', 'エリア', '地形', 'ジオラマ', '再試行', '正規化'],
    'ko-KR': ['미리 보기 모드', '지역', '지형', '디오라마', '다시 시도', '정규화'],
    'de-DE': ['Vorschaumodus', 'Gebiet', 'Gelände', 'Diorama', 'Erneut versuchen', 'Normieren'],
    'es-ES': ['Modo de vista previa', 'Zona', 'Terreno', 'Diorama', 'Reintentar', 'Normalizar'],
    'fr-FR': ['Mode d’aperçu', 'Zone', 'Terrain', 'Maquette', 'Réessayer', 'Normaliser'],
    'pt-BR': ['Modo de visualização', 'Área', 'Terreno', 'Diorama', 'Tentar novamente', 'Normalizar'],
    'ru-RU': ['Режим просмотра', 'Область', 'Рельеф', 'Макет', 'Повторить', 'Нормализация'],
    'it-IT': ['Modalità di anteprima', 'Zona', 'Terreno', 'Diorama', 'Riprova', 'Normalizza'],
    'id-ID': ['Mode pratinjau', 'Area', 'Medan', 'Diorama', 'Coba lagi', 'Normalisasi'],
    'th-TH': ['โหมดแสดงตัวอย่าง', 'พื้นที่', 'ภูมิประเทศ', 'ไดโอรามา', 'ลองอีกครั้ง', 'ปรับสเกล'],
    'vi-VN': ['Chế độ xem trước', 'Khu vực', 'Địa hình', 'Sa bàn', 'Thử lại', 'Chuẩn hóa'],
    'ar-SA': ['وضع المعاينة', 'المنطقة', 'التضاريس', 'المجسم', 'إعادة المحاولة', 'التوحيد'],
    'ms-MY': ['Mod pratonton', 'Kawasan', 'Rupa bumi', 'Diorama', 'Cuba lagi', 'Normalkan'],
    'pl-PL': ['Tryb podglądu', 'Obszar', 'Teren', 'Diorama', 'Spróbuj ponownie', 'Normalizuj'],
    'sv-SE': ['Förhandsvisningsläge', 'Område', 'Terräng', 'Diorama', 'Försök igen', 'Normalisera'],
    'el-GR': ['Λειτουργία προεπισκόπησης', 'Περιοχή', 'Έδαφος', 'Διόραμα', 'Δοκιμή ξανά', 'Κανονικοποίηση'],
    'hi-IN': ['पूर्वावलोकन मोड', 'क्षेत्र', 'भूभाग', 'डायोरामा', 'फिर से कोशिश करें', 'सामान्यीकरण'],
    'uk-UA': ['Режим перегляду', 'Область', 'Рельєф', 'Макет', 'Повторити', 'Нормалізація'],
    'tr-TR': ['Önizleme modu', 'Bölge', 'Arazi', 'Diyorama', 'Yeniden dene', 'Normalleştir'],
};
