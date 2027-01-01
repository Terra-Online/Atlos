import { checksum } from '../storage.ts';
import { serve } from '../workers.ts';

serve<string, string>(checksum);
