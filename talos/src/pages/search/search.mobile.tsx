import type { FC } from 'react';
import SearchShared from '@/pages/search/search.shared';

interface SearchMobileProps {
  width?: number | string; // allow parent to control width flexibly
  collapsed?: boolean;
}

const SearchMobile: FC<SearchMobileProps> = ({ width = '100%', collapsed }) => {
  return <SearchShared width={width} mobile collapsed={collapsed} />;
};

export default SearchMobile;
