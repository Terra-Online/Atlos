import type { Lang } from '@/locale';

type Labels = [overview: string, dial: string, mesh: string, back: string, retry: string, normalize: string];

export const worldLabels: Record<Lang, Labels> = {
    'en-US': ['Diorama overview', 'Diorama model', 'Terrain mesh', 'Back to area', 'Retry', 'Normalize elevation'],
    'zh-CN': ['全局箱庭', '表盘建模', '实际网格', '返回区域', '重试', '海拔归一化'],
    'zh-HK': ['全局箱庭', '錶盤建模', '實際網格', '返回區域', '重試', '海拔正規化'],
    'ja-JP': ['箱庭全体図', 'ジオラマ模型', '地形メッシュ', 'エリアに戻る', '再試行', '標高を正規化'],
    'ko-KR': ['디오라마 전체 보기', '디오라마 모형', '실제 지형', '지역으로 돌아가기', '다시 시도', '고도 정규화'],
    'de-DE': ['Diorama-Übersicht', 'Dioramamodell', 'Geländenetz', 'Zurück zum Gebiet', 'Erneut versuchen', 'Höhe normalisieren'],
    'es-ES': ['Vista general del diorama', 'Modelo del diorama', 'Malla del terreno', 'Volver a la zona', 'Reintentar', 'Normalizar altitud'],
    'fr-FR': ['Vue d’ensemble du diorama', 'Maquette', 'Maillage du terrain', 'Retour à la zone', 'Réessayer', 'Normaliser l’altitude'],
    'pt-BR': ['Visão geral do diorama', 'Modelo do diorama', 'Malha do terreno', 'Voltar à área', 'Tentar novamente', 'Normalizar altitude'],
    'ru-RU': ['Обзор диорамы', 'Макет', 'Сетка рельефа', 'Вернуться в область', 'Повторить', 'Нормализовать высоту'],
    'it-IT': ['Panoramica del diorama', 'Modello del diorama', 'Mesh del terreno', 'Torna all’area', 'Riprova', 'Normalizza altitudine'],
    'id-ID': ['Ikhtisar diorama', 'Model diorama', 'Mesh medan', 'Kembali ke area', 'Coba lagi', 'Normalisasi ketinggian'],
    'th-TH': ['ภาพรวมไดโอรามา', 'แบบจำลองไดโอรามา', 'เมชภูมิประเทศ', 'กลับไปยังพื้นที่', 'ลองอีกครั้ง', 'ปรับมาตราส่วนความสูง'],
    'vi-VN': ['Tổng quan sa bàn', 'Mô hình sa bàn', 'Lưới địa hình', 'Về khu vực', 'Thử lại', 'Chuẩn hóa cao độ'],
    'ar-SA': ['نظرة عامة على المجسم', 'نموذج المجسم', 'شبكة التضاريس', 'العودة إلى المنطقة', 'إعادة المحاولة', 'توحيد مقياس الارتفاع'],
    'ms-MY': ['Gambaran keseluruhan diorama', 'Model diorama', 'Jejaring rupa bumi', 'Kembali ke kawasan', 'Cuba lagi', 'Normalkan ketinggian'],
    'pl-PL': ['Przegląd dioramy', 'Model dioramy', 'Siatka terenu', 'Wróć do obszaru', 'Spróbuj ponownie', 'Normalizuj wysokość'],
    'sv-SE': ['Dioramaöversikt', 'Dioramamodell', 'Terrängnät', 'Tillbaka till området', 'Försök igen', 'Normalisera höjd'],
    'el-GR': ['Επισκόπηση διοράματος', 'Μοντέλο διοράματος', 'Πλέγμα εδάφους', 'Επιστροφή στην περιοχή', 'Δοκιμή ξανά', 'Κανονικοποίηση υψομέτρου'],
    'hi-IN': ['डायोरामा का अवलोकन', 'डायोरामा मॉडल', 'भूभाग मेश', 'क्षेत्र में लौटें', 'फिर से कोशिश करें', 'ऊँचाई का पैमाना एक करें'],
    'uk-UA': ['Огляд діорами', 'Макет діорами', 'Сітка рельєфу', 'Повернутися до області', 'Повторити', 'Нормалізувати висоту'],
    'tr-TR': ['Diyorama genel görünümü', 'Diyorama modeli', 'Arazi ağı', 'Alana dön', 'Yeniden dene', 'Rakımı normalleştir'],
};
