import type { Lang } from '@/locale';

type Labels = [overview: string, dial: string, mesh: string, back: string, retry: string];

export const worldLabels: Record<Lang, Labels> = {
    'en-US': ['Diorama overview', 'Diorama model', 'Terrain mesh', 'Back to area', 'Retry'],
    'zh-CN': ['全局箱庭', '表盘建模', '实际网格', '返回区域', '重试'],
    'zh-HK': ['全局箱庭', '錶盤建模', '實際網格', '返回區域', '重試'],
    'ja-JP': ['箱庭全体図', 'ジオラマ模型', '地形メッシュ', 'エリアに戻る', '再試行'],
    'ko-KR': ['디오라마 전체 보기', '디오라마 모형', '실제 지형', '지역으로 돌아가기', '다시 시도'],
    'de-DE': ['Diorama-Übersicht', 'Dioramamodell', 'Geländenetz', 'Zurück zum Gebiet', 'Erneut versuchen'],
    'es-ES': ['Vista general del diorama', 'Modelo del diorama', 'Malla del terreno', 'Volver a la zona', 'Reintentar'],
    'fr-FR': ['Vue d’ensemble du diorama', 'Maquette', 'Maillage du terrain', 'Retour à la zone', 'Réessayer'],
    'pt-BR': ['Visão geral do diorama', 'Modelo do diorama', 'Malha do terreno', 'Voltar à área', 'Tentar novamente'],
    'ru-RU': ['Обзор диорамы', 'Макет', 'Сетка рельефа', 'Вернуться в область', 'Повторить'],
    'it-IT': ['Panoramica del diorama', 'Modello del diorama', 'Mesh del terreno', 'Torna all’area', 'Riprova'],
    'id-ID': ['Ikhtisar diorama', 'Model diorama', 'Mesh medan', 'Kembali ke area', 'Coba lagi'],
    'th-TH': ['ภาพรวมไดโอรามา', 'แบบจำลองไดโอรามา', 'เมชภูมิประเทศ', 'กลับไปยังพื้นที่', 'ลองอีกครั้ง'],
    'vi-VN': ['Tổng quan sa bàn', 'Mô hình sa bàn', 'Lưới địa hình', 'Về khu vực', 'Thử lại'],
    'ar-SA': ['نظرة عامة على المجسم', 'نموذج المجسم', 'شبكة التضاريس', 'العودة إلى المنطقة', 'إعادة المحاولة'],
    'ms-MY': ['Gambaran keseluruhan diorama', 'Model diorama', 'Jejaring rupa bumi', 'Kembali ke kawasan', 'Cuba lagi'],
    'pl-PL': ['Przegląd dioramy', 'Model dioramy', 'Siatka terenu', 'Wróć do obszaru', 'Spróbuj ponownie'],
    'sv-SE': ['Dioramaöversikt', 'Dioramamodell', 'Terrängnät', 'Tillbaka till området', 'Försök igen'],
    'el-GR': ['Επισκόπηση διοράματος', 'Μοντέλο διοράματος', 'Πλέγμα εδάφους', 'Επιστροφή στην περιοχή', 'Δοκιμή ξανά'],
    'hi-IN': ['डायोरामा का अवलोकन', 'डायोरामा मॉडल', 'भूभाग मेश', 'क्षेत्र में लौटें', 'फिर से कोशिश करें'],
    'uk-UA': ['Огляд діорами', 'Макет діорами', 'Сітка рельєфу', 'Повернутися до області', 'Повторити'],
    'tr-TR': ['Diyorama genel görünümü', 'Diyorama modeli', 'Arazi ağı', 'Alana dön', 'Yeniden dene'],
};
