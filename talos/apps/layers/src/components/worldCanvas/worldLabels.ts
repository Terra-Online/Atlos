import type { Lang } from '@/locale';

type Labels = [mode: string, region: string, terrain: string, diorama: string, retry: string, normalize: string, loadFailed: string];

export const worldLabels: Record<Lang, Labels> = {
    'en-US': ['Preview mode', 'Region', 'Terrain', 'Diorama', 'Retry', 'Normalize', 'Couldn’t load the map preview.'],
    'zh-CN': ['预览模式', '分区预览', '全局预览', '白模预览', '重试', '海拔归一', '地图预览加载失败。'],
    'zh-HK': ['預覽模式', '分區預覽', '全局預覽', '白模預覽', '重試', '海拔歸一', '地圖預覽載入失敗。'],
    'ja-JP': ['プレビューモード', 'エリア', '地形', 'ジオラマ', '再試行', '正規化', 'マップのプレビューを読み込めませんでした。'],
    'ko-KR': ['미리 보기 모드', '지역', '지형', '디오라마', '다시 시도', '정규화', '지도 미리보기를 불러오지 못했습니다.'],
    'de-DE': ['Vorschaumodus', 'Gebiet', 'Gelände', 'Diorama', 'Erneut versuchen', 'Normieren', 'Die Kartenvorschau konnte nicht geladen werden.'],
    'es-ES': ['Modo de vista previa', 'Zona', 'Terreno', 'Diorama', 'Reintentar', 'Normalizar', 'No se pudo cargar la vista previa del mapa.'],
    'fr-FR': ['Mode d’aperçu', 'Zone', 'Terrain', 'Maquette', 'Réessayer', 'Normaliser', 'Impossible de charger l’aperçu de la carte.'],
    'pt-BR': ['Modo de visualização', 'Área', 'Terreno', 'Diorama', 'Tentar novamente', 'Normalizar', 'Não foi possível carregar a prévia do mapa.'],
    'ru-RU': ['Режим просмотра', 'Область', 'Рельеф', 'Макет', 'Повторить', 'Нормализация', 'Не удалось загрузить предпросмотр карты.'],
    'it-IT': ['Modalità di anteprima', 'Zona', 'Terreno', 'Diorama', 'Riprova', 'Normalizza', 'Impossibile caricare l’anteprima della mappa.'],
    'id-ID': ['Mode pratinjau', 'Area', 'Medan', 'Diorama', 'Coba lagi', 'Normalisasi', 'Pratinjau peta gagal dimuat.'],
    'th-TH': ['โหมดแสดงตัวอย่าง', 'พื้นที่', 'ภูมิประเทศ', 'ไดโอรามา', 'ลองอีกครั้ง', 'ปรับสเกล', 'ไม่สามารถโหลดตัวอย่างแผนที่ได้'],
    'vi-VN': ['Chế độ xem trước', 'Khu vực', 'Địa hình', 'Sa bàn', 'Thử lại', 'Chuẩn hóa', 'Không thể tải bản xem trước bản đồ.'],
    'ar-SA': ['وضع المعاينة', 'المنطقة', 'التضاريس', 'المجسم', 'إعادة المحاولة', 'التوحيد', 'تعذّر تحميل معاينة الخريطة.'],
    'ms-MY': ['Mod pratonton', 'Kawasan', 'Rupa bumi', 'Diorama', 'Cuba lagi', 'Normalkan', 'Pratonton peta gagal dimuatkan.'],
    'pl-PL': ['Tryb podglądu', 'Obszar', 'Teren', 'Diorama', 'Spróbuj ponownie', 'Normalizuj', 'Nie udało się wczytać podglądu mapy.'],
    'sv-SE': ['Förhandsvisningsläge', 'Område', 'Terräng', 'Diorama', 'Försök igen', 'Normalisera', 'Det gick inte att läsa in kartförhandsvisningen.'],
    'el-GR': ['Λειτουργία προεπισκόπησης', 'Περιοχή', 'Έδαφος', 'Διόραμα', 'Δοκιμή ξανά', 'Κανονικοποίηση', 'Δεν ήταν δυνατή η φόρτωση της προεπισκόπησης του χάρτη.'],
    'hi-IN': ['पूर्वावलोकन मोड', 'क्षेत्र', 'भूभाग', 'डायोरामा', 'फिर से कोशिश करें', 'सामान्यीकरण', 'मैप का प्रीव्यू लोड नहीं हो सका।'],
    'uk-UA': ['Режим перегляду', 'Область', 'Рельєф', 'Макет', 'Повторити', 'Нормалізація', 'Не вдалося завантажити попередній перегляд мапи.'],
    'tr-TR': ['Önizleme modu', 'Bölge', 'Arazi', 'Diyorama', 'Yeniden dene', 'Normalleştir', 'Harita önizlemesi yüklenemedi.'],
};
